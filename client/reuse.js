import { Clock } from './clock.js';
import { contextMediaOptions, normalizeViewportSize } from './capture.js';
import { selectors } from './locators.js';

const PARAMS_ALLOWING_REUSE = [
  'colorScheme',
  'forcedColors',
  'reducedMotion',
  'contrast',
  'screen',
  'userAgent',
  'viewport',
  'testIdAttributeName',
];

const DEFAULT_CONTEXT_OPTIONS = {
  noDefaultViewport: false,
  ignoreHTTPSErrors: false,
  javaScriptEnabled: true,
  bypassCSP: false,
  offline: false,
  isMobile: false,
  hasTouch: false,
  acceptDownloads: 'accept',
  strictSelectors: false,
  locateOnlyVisible: false,
  serviceWorkers: 'allow',
  locale: 'en-US',
};

const EMPTY_MEDIA = {
  media: null,
  colorScheme: null,
  reducedMotion: null,
  forcedColors: null,
  contrast: null,
};

const CLOCK_METHODS = [
  'install',
  'setFixedTime',
  'setSystemTime',
  'pauseAt',
  'runFor',
  'fastForward',
  'resume',
];

const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

const browserReuse = new WeakMap();
const contextReuse = new WeakMap();
const instrumentedPages = new WeakSet();

export function createInstrumentation() {
  const listeners = [];
  return new Proxy({}, {
    get(obj, prop) {
      if (typeof prop !== 'string') return obj[prop];
      if (prop === 'addListener') return listener => { listeners.push(listener); };
      if (prop === 'removeListener') return listener => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      };
      if (prop === 'removeAllListeners') return () => { listeners.length = 0; };
      if (prop.startsWith('run')) {
        return async (...params) => {
          for (const listener of [...listeners])
            await listener[prop]?.(...params);
        };
      }
      if (prop.startsWith('on')) {
        return (...params) => {
          for (const listener of [...listeners])
            listener[prop]?.(...params);
        };
      }
      return obj[prop];
    },
  });
}

function stableJSON(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stableJSON);
  if (value instanceof RegExp) return { __regexp: value.source, flags: value.flags };
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = stableJSON(value[key]);
  }
  return sorted;
}

export function reusableContextHash(options = {}) {
  const copy = { ...options };
  if (copy.viewport === null) {
    copy.noDefaultViewport = true;
  } else if (copy.noDefaultViewport === undefined) {
    copy.noDefaultViewport = false;
  }
  if (Array.isArray(copy.selectorEngines) && copy.selectorEngines.length === 0)
    delete copy.selectorEngines;
  for (const key of Object.keys(copy)) {
    if (copy[key] === undefined) delete copy[key];
    else if (Object.hasOwn(DEFAULT_CONTEXT_OPTIONS, key) && copy[key] === DEFAULT_CONTEXT_OPTIONS[key])
      delete copy[key];
  }
  for (const key of PARAMS_ALLOWING_REUSE)
    delete copy[key];
  return JSON.stringify(stableJSON(copy));
}

function recordOrigin(state, url) {
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'http:' || parsed?.protocol === 'https:')
    state.origins.add(parsed.origin);
}

function wrapClock(clock, state) {
  for (const method of CLOCK_METHODS) {
    const orig = clock[method].bind(clock);
    clock[method] = (...args) => {
      state.clockUsed = true;
      return orig(...args);
    };
  }
  return clock;
}

function resolveViewport(options) {
  if (options.viewport === null) return null;
  return normalizeViewportSize(options.viewport ?? DEFAULT_VIEWPORT, 'viewport');
}

function resolveUserAgent(options) {
  const ua = options.userAgent;
  if (ua === undefined || ua === '') return undefined;
  if (typeof ua !== 'string') throw new TypeError('userAgent must be a string');
  if (/[\0\r\n]/.test(ua)) throw new TypeError('userAgent contains invalid header characters');
  return ua;
}

function isInternalWebSocketScript(fn) {
  return typeof fn === 'string' && fn.includes('__blood_websocket_');
}

function instrumentPageForReuse(context, state, page) {
  if (instrumentedPages.has(page)) return;
  instrumentedPages.add(page);

  const pageSet = new Set();
  state.pageDisposables.set(page, pageSet);

  const recordFrame = frame => {
    try { recordOrigin(state, frame.url()); } catch {}
  };
  page.on('framenavigated', recordFrame);
  for (const frame of page.frames()) recordFrame(frame);

  // Wrap page.exposeBinding so bindings are silenced immediately on disconnect
  // and disposed cleanly on reset.
  const origExposeBinding = page.exposeBinding;
  page.exposeBinding = async function exposeBinding(name, callback, fromContext = false) {
    const gen = state.generation;
    const guarded = (...args) => {
      if (state.generation !== gen || state.disconnected) return undefined;
      return callback(...args);
    };
    const disposable = await origExposeBinding.call(this, name, guarded, fromContext);
    if (!fromContext) pageSet.add(disposable);
    return disposable;
  };

  // Wrap page.addInitScript to track user-added scripts while skipping
  // internal websocket route scripts and context-managed scripts.
  const origAddInitScript = page.addInitScript;
  page.addInitScript = async function addInitScript(fn, arg, options, initial = false, contextKey = '') {
    const disposable = await origAddInitScript.call(this, fn, arg, options, initial, contextKey);
    if (!contextKey && !isInternalWebSocketScript(fn))
      pageSet.add(disposable);
    return disposable;
  };
}

async function applyPageEmulation(context, state, page) {
  if (!page || page.isClosed()) return;
  if (context._viewport) {
    await page.setViewportSize(context._viewport).catch(() => {});
  }
  await page.emulateMedia({ ...EMPTY_MEDIA, ...context._media }).catch(() => {});
  if (context._driver.engine === 'chromium' && state.userAgentTouched) {
    const ua = context._userAgent ?? state.defaultUserAgent;
    if (typeof ua === 'string') {
      const session = await context.newCDPSession(page).catch(() => null);
      if (session) {
        try {
          await session.send('Emulation.setUserAgentOverride', { userAgent: ua }).catch(() => {});
        } finally {
          await session.detach().catch(() => {});
        }
      }
    }
  }
}

function instrumentContextForReuse(context, options) {
  const existing = contextReuse.get(context);
  if (existing) return existing;

  const state = {
    generation: 0,
    disconnected: false,
    disposables: new Set(),
    pageDisposables: new Map(),
    clockUsed: false,
    origins: new Set(),
    overridden: false,
    userAgentTouched: options.userAgent !== undefined,
    defaultUserAgent: undefined,
    initialStorageState: options.storageState,
    options: { ...options },
  };
  contextReuse.set(context, state);
  context._forReuse = true;

  // Only restore settings touched by the test. Most reuses need no extra IPC.
  const changed = state.changedSettings = new Set();
  for (const name of ['setOffline', 'setExtraHTTPHeaders', 'grantPermissions', 'clearPermissions', 'setGeolocation']) {
    const original = context[name];
    context[name] = function(...args) {
      changed.add(name);
      return original.apply(this, args);
    };
  }
  wrapClock(context.clock, state);

  // Guard and track context-level bindings.
  const origExposeBinding = context.exposeBinding;
  context.exposeBinding = async function exposeBinding(name, callback) {
    if (typeof callback !== 'function')
      return origExposeBinding.call(this, name, callback);
    const gen = state.generation;
    const guarded = (...args) => {
      if (state.generation !== gen || state.disconnected) return undefined;
      return callback(...args);
    };
    const disposable = await origExposeBinding.call(this, name, guarded);
    state.disposables.add(disposable);
    return disposable;
  };

  // Track context-level init scripts (serviceWorkers: 'block' was already
  // installed during #createContext before instrumentation, so it persists).
  const origAddInitScript = context.addInitScript;
  context.addInitScript = async function addInitScript(fn, arg, opts) {
    const disposable = await origAddInitScript.call(this, fn, arg, opts);
    state.disposables.add(disposable);
    return disposable;
  };

  // Ensure every page created after reuse gets wrapped and receives updated
  // viewport / media / userAgent overrides.
  const origPreparePage = context._preparePage;
  context._preparePage = async function _preparePage(page) {
    await origPreparePage.call(this, page);
    instrumentPageForReuse(context, state, page);
    // _preparePage itself holds the driver queue. Emulation enqueues
    // further operations, so await them in newPage's post-queue setup.
    if (state.overridden) {
      page._bindingSetup = Promise.resolve(page._bindingSetup)
        .then(() => applyPageEmulation(context, state, page));
      page._bindingSetup.catch(error => { page._eventFailure = error; });
    }
  };

  for (const page of context._pages)
    instrumentPageForReuse(context, state, page);

  return state;
}

async function clearChromiumBrowserState(context, page, state) {
  if (context._driver.engine !== 'chromium' || !page || page.isClosed()) return;
  const session = await context.newCDPSession(page).catch(() => null);
  if (!session) return;
  try {
    await session.send('Network.clearBrowserCache').catch(() => {});
    await Promise.all(Array.from(state.origins, origin =>
      session.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {})));
    if (state.userAgentTouched) {
      const ua = context._userAgent ?? state.defaultUserAgent;
      if (typeof ua === 'string')
        await session.send('Emulation.setUserAgentOverride', { userAgent: ua }).catch(() => {});
    }
  } finally {
    await session.detach().catch(() => {});
  }
}

async function captureDefaultUserAgent(context, page, state) {
  if (state.defaultUserAgent !== undefined || context._driver.engine !== 'chromium') return;
  if (!page || page.isClosed()) return;
  const session = await context.newCDPSession(page).catch(() => null);
  if (!session) return;
  try {
    const info = await session.send('Browser.getVersion').catch(() => null);
    if (typeof info?.userAgent === 'string')
      state.defaultUserAgent = info.userAgent;
  } finally {
    await session.detach().catch(() => {});
  }
}

async function resetClock(context, state, page) {
  if (!state.clockUsed) return;
  await context._driver.run(async () => {
    if (context.isClosed()) return;
    await context._driver.send('clock.update', {
      context: context._id,
      value: JSON.stringify({ source: '/* clock reset */', expression: "''" }),
    });
  }).catch(() => {});
  const freshClock = wrapClock(new Clock(context), state);
  context.clock = freshClock;
  if (page && !page.isClosed()) page.clock = freshClock;
  state.clockUsed = false;
}

async function resetWebSocketRoutes(context, page) {
  if (context._webSocketRules) context._webSocketRules.length = 0;
  if (page && !page.isClosed()) {
    if (page._webSocketRules) page._webSocketRules.length = 0;
    await Promise.resolve(page._setupWebSocketRoutes?.()).catch(() => {});
  }
}

async function disposeAllTracked(state) {
  const pending = [];
  for (const disposable of state.disposables)
    pending.push(Promise.resolve().then(() => disposable.dispose()).catch(() => {}));
  state.disposables.clear();
  for (const [page, set] of state.pageDisposables) {
    for (const disposable of set)
      pending.push(Promise.resolve().then(() => disposable.dispose()).catch(() => {}));
    set.clear();
    // Do not retain every page which earlier users of this context closed.
    if (page.isClosed()) state.pageDisposables.delete(page);
  }
  await Promise.allSettled(pending);
}

async function resetForReuse(context, state, options) {
  // 1. Silence bindings immediately so beforeunload handlers triggered by
  //    navigation/close cannot invoke stale user callbacks.
  state.disconnected = true;
  state.generation++;

  // 2. Reset tracing (stops any active trace/chunk without saving).
  if (context.tracing._started) await context.tracing.stop().catch(() => {});
  await context.request?.tracing?.stop?.().catch(() => {});

  // 3. Apply reusable context options.
  const prevUserAgent = context._userAgent;
  const media = contextMediaOptions(options);
  const viewport = resolveViewport(options);
  const userAgent = resolveUserAgent(options);
  if (options.testIdAttributeName !== undefined)
    selectors.setTestIdAttribute(options.testIdAttributeName);

  context._media = media;
  context._viewport = viewport;
  context._userAgent = userAgent;
  if (userAgent !== prevUserAgent) state.userAgentTouched = true;
  state.options = { ...options };
  state.overridden = true;

  // 4. Close extra pages early, keeping at most the first live page.
  let page = context.pages()[0];
  const allPages = [...context._pages];
  for (const other of allPages) {
    if (other !== page)
      await other.close().catch(() => {});
  }
  if (page && (page.isClosed() || page._closing || page._crashed)) {
    await page.close().catch(() => {});
    page = undefined;
  }

  // Capture default UA before overriding if needed.
  if (state.userAgentTouched && !state.defaultUserAgent && page && prevUserAgent === undefined)
    await captureDefaultUserAgent(context, page, state);

  // 5. Clear HTTP routes and WebSocket routes.
  await context.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  if (page) await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
  await resetWebSocketRoutes(context, page);

  // 6. Navigate surviving page to about:blank first so no page scripts keep running.
  let left = true;
  if (page && !page.isClosed())
    await page.goto('about:blank').catch(() => { left = false; });

  // Reset mutable network state before restoring storage for the next user.
  // Page headers take precedence over context headers, even after navigation.
  if (page?._headers && !page.isClosed()) await page.setExtraHTTPHeaders({});
  const changed = state.changedSettings;
  if (changed.has('setExtraHTTPHeaders')) await context.setExtraHTTPHeaders(options.extraHTTPHeaders ?? {});
  if (changed.has('setOffline')) await context.setOffline(options.offline ?? false);
  if (changed.has('grantPermissions') || changed.has('clearPermissions')) {
    await context.clearPermissions();
    if (options.permissions?.length) await context.grantPermissions(options.permissions);
  }
  if (changed.has('setGeolocation')) await context.setGeolocation(options.geolocation ?? null);
  changed.clear();

  // 7. Dispose tracked context and page bindings / init scripts. The document
  //    from step 6 is only clean if none of them, nor a clock, ran in it.
  const tainted = !left || state.clockUsed || state.userAgentTouched || state.disposables.size > 0 ||
    [...state.pageDisposables.values()].some(set => set.size > 0);
  await disposeAllTracked(state);

  // 8. Reset clock emulation.
  await resetClock(context, state, page);

  // 9. Clear Chromium HTTP cache & stop any hung service workers.
  const hadOrigins = state.origins.size > 0;
  let cacheTarget = page;
  let tempCachePage;
  if (!cacheTarget && hadOrigins && context._driver.engine === 'chromium') {
    tempCachePage = await context.newPage().catch(() => null);
    cacheTarget = tempCachePage;
  }
  await clearChromiumBrowserState(context, cacheTarget, state);

  // 10. Reset cookies, localStorage, indexedDB, OPFS, service workers.
  //     Re-apply initial storageState if this context was created with one.
  const targetState = state.initialStorageState !== undefined
    ? state.initialStorageState
    : { cookies: [], origins: [] };
  await context.setStorageState(targetState, { clear: true });
  state.origins.clear();
  if (tempCachePage) {
    // Matches Playwright: when clearing origins with no surviving page, the
    // page created for storage reset remains as context.pages()[0].
    page = tempCachePage;
  } else if (!page && hadOrigins) {
    page = await context.newPage();
  }

  // 11. Re-navigate to about:blank once init scripts & clock are gone.
  if (tainted && page && !page.isClosed())
    await page.goto('about:blank').catch(() => {});

  // 12. Reset viewport, media, userAgent, and mouse position on the surviving page.
  if (page && !page.isClosed()) {
    await applyPageEmulation(context, state, page);
    await page.mouse.move(-1, -1).catch(() => {});
  }

  // 13. Re-enable bindings for the next consumer.
  state.disconnected = false;
}

export async function disconnectFromReusedContext(browser, _reason = 'reusedContext') {
  const entry = browserReuse.get(browser);
  const context = entry?.context;
  if (!context || context.isClosed()) return;
  const state = contextReuse.get(context);
  await browser._instrumentation?.runBeforeCloseBrowserContext(context);
  if (state) {
    state.disconnected = true;
    state.generation++;
  }
  entry.disconnected = true;
}

export async function newContextForReuse(browser, options = {}) {
  if (browser.isClosed())
    throw new Error('Target page, context or browser has been closed');
  const nextOptions = { ...options };
  await browser._instrumentation?.runBeforeCreateBrowserContext(nextOptions);
  const hash = reusableContextHash(nextOptions);
  let entry = browserReuse.get(browser);

  if (!entry?.context || entry.context.isClosed() || entry.hash !== hash) {
    if (entry?.context && !entry.context.isClosed())
      await entry.context.close({ reason: 'Context reused' }).catch(() => {});
    const context = await browser.newContext(nextOptions);
    instrumentContextForReuse(context, nextOptions);
    entry = { context, hash, disconnected: false };
    browserReuse.set(browser, entry);
    if (browser._localReuse?.take(hash)) await context.newPage();
    await browser._instrumentation?.runAfterCreateBrowserContext(context);
    return context;
  }

  const context = entry.context;
  const state = instrumentContextForReuse(context, nextOptions);
  await resetForReuse(context, state, nextOptions);
  entry.disconnected = false;
  await browser._instrumentation?.runAfterCreateBrowserContext(context);
  return context;
}

export function rememberReuseShape(browser) {
  const entry = browserReuse.get(browser);
  if (!browser._localReuse || !entry || entry.context.isClosed()) return;
  const state = contextReuse.get(entry.context);
  browser._localReuse.remember(entry.hash, entry.context.pages().length > 0 || state.origins.size > 0);
}
