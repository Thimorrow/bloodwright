import { getCallSites } from 'node:util';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { FixturePool, parseFixtureDependencies, setFixtureSite, checkRegistrationErrors } from './fixtures.js';
import { request as apiRequest } from './api.js';
import { saveAttachment, snapshotFile } from './test-artifacts.js';
import { expect } from './expect.js';

export { chromium, firefox, webkit, selectors, request, errors, devices } from './index.js';
export { expect };
export { mergeExpects } from './expect.js';

export async function rafraf(target, count = 1) {
  for (let i = 0; i < count; i++) {
    await target.evaluate(() => new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  }
}

const VALID_MODES = new Set(['default', 'parallel', 'serial']);

let nextScopeId = 1;

function createScope(title, parent = null, overrides = {}) {
  return {
    id: nextScopeId++,
    title,
    parent,
    only: Boolean(overrides.only),
    skip: Boolean(overrides.skip),
    fixme: Boolean(overrides.fixme),
    fail: Boolean(overrides.fail),
    mode: overrides.mode ?? null,
    retries: overrides.retries,
    timeout: overrides.timeout,
    annotations: overrides.annotations ? [...overrides.annotations] : [],
    tags: overrides.tags ? [...overrides.tags] : [],
    locks: overrides.locks ?? [],
    modifiers: [],
    useOverrides: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
  };
}

let rootScope = createScope('');
const suiteScope = new AsyncLocalStorage();
const scopes = () => suiteScope.getStore() ?? [rootScope];
const pendingSuites = [];

// Nested suites can register further suites while the module is loading.
// Observe rejections immediately and report them as discovery failures.
export async function finishDiscovery() {
  checkRegistrationErrors();
  if (duplicates.length) {
    const error = Error('duplicate test title');
    error.duplicates = duplicates.splice(0);
    throw error;
  }
  while (pendingSuites.length) {
    const results = await Promise.all(pendingSuites.splice(0));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
export const registry = new Map();
const duplicates = [];

export class SkipSignal extends Error {
  constructor(kind = 'skip', description = undefined) {
    super(description || (kind === 'fixme' ? 'Test marked fixme' : 'Test skipped'));
    this.name = 'SkipSignal';
    this.kind = kind;
    this.description = description;
  }
}

export class StepSkipSignal extends Error {
  constructor(description = undefined) {
    super(description || 'Step skipped');
    this.name = 'StepSkipSignal';
    this.description = description;
  }
}

const activeRun = new AsyncLocalStorage();

export function runWithTestContext(ctx, fn) {
  return activeRun.run(ctx, fn);
}

export function getActiveTestContext() {
  return activeRun.getStore();
}

export function resetRegistry() {
  registry.clear();
  duplicates.length = 0;
  rootScope = createScope('');
  pendingSuites.length = 0;
}

function normalizeTag(tag) {
  if (tag === undefined) return [];
  const list = Array.isArray(tag) ? tag : [tag];
  for (const item of list) {
    if (typeof item !== 'string') throw new TypeError('Test tag must be a string');
  }
  return [...list];
}

function normalizeAnnotation(annotation) {
  if (annotation === undefined) return [];
  const list = Array.isArray(annotation) ? annotation : [annotation];
  return list.map(item => {
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') {
      throw new TypeError('Annotation must be an object with a string "type" field');
    }
    return item.description !== undefined
      ? { type: item.type, description: String(item.description) }
      : { type: item.type };
  });
}

function normalizeLocks(input, key) {
  const locks = input === undefined ? [] : Array.isArray(input) ? input : [input];
  if (locks.some(lock => typeof lock !== 'string')) throw TypeError(key + ' must be a string or an array of strings');
  return [...locks];
}

export function declaredLocks(entry) {
  return [...new Set([...entry.scopes, entry].flatMap(part => part.locks))];
}

function normalizeDetails(details) {
  if (details === undefined || details === null) return { tags: [], annotations: [], locks:[] };
  if (typeof details !== 'object') throw new TypeError('Test details must be an object');
  return {
    tags: normalizeTag(details.tag),
    locks: normalizeLocks(details.lock, 'details.lock'),
    annotations: normalizeAnnotation(details.annotation),
  };
}

function parseTestArgs(title, second, third, { allowMissingCallback = false } = {}) {
  if (typeof title !== 'string' || !title) {
    throw new Error('Empty, invalid or duplicate test: ' + title);
  }
  let details = {};
  let callback;
  if (typeof second === 'function') {
    callback = second;
  } else if (second !== undefined && typeof second === 'object' && second !== null) {
    details = second;
    callback = third;
  } else if (second === undefined && allowMissingCallback) {
    callback = () => {};
  }
  if (callback === undefined && allowMissingCallback) {
    callback = () => {};
  }
  if (typeof callback !== 'function') {
    const fullTitle = [...scopes().map(s => s.title), title].filter(Boolean).join(' › ');
    throw new Error('Empty, invalid or duplicate test: ' + fullTitle);
  }
  return { title, ...normalizeDetails(details), callback };
}

function parseDescribeArgs(args) {
  if (args.length === 1 && typeof args[0] === 'function') {
    return { title: '', tags: [], annotations: [], define: args[0] };
  }
  const [title, second, third] = args;
  if (typeof title !== 'string') {
    throw new TypeError('Describe title must be a string');
  }
  let details = {};
  let define;
  if (typeof second === 'function') {
    define = second;
  } else if (second && typeof second === 'object') {
    details = second;
    define = third;
  }
  if (typeof define !== 'function') {
    throw new TypeError('Describe callback must be a function');
  }
  return { title, ...normalizeDetails(details), define };
}

function parseHookArgs(first, second, hookName) {
  if (process.env.BLOOD_INLINE_CONFIG)
    throw Error('Playwright Test did not expect test.' + hookName + '() to be called here');
  let title = '';
  let fn;
  if (typeof first === 'string') {
    title = first;
    fn = second;
  } else {
    fn = first;
  }
  if (typeof fn !== 'function') {
    throw new TypeError(`${hookName} hook callback must be a function`);
  }
  const deps = parseFixtureDependencies(fn, { allowPlaceholder: true });
  return { title, fn, deps, location:process.env.BLOOD_INLINE_PROJECT ? modifierLocation() : undefined };
}

function modifierDescription(args) {
  return args.length === 1 && typeof args[0] === 'string' ? args[0] :
    args[1] !== undefined ? String(args[1]) : undefined;
}

function modifierAnnotation(type, description, location) {
  return {type, ...(description !== undefined ? {description} : {}), ...(location ? {location} : {})};
}

function applyRuntimeModifier(kind, args, info) {
  if (typeof args[0] === 'function')
    throw Error('test.' + kind + '() with a function can only be called inside describe block');
  if (typeof args[1] === 'function' || typeof args[2] === 'function')
    throw Error('It looks like you are calling test.' + kind + '() inside the test and pass a callback. Pass a condition and optional description instead.');
  if (args.length && !args[0]) return;
  const description = modifierDescription(args);
  const annotation = modifierAnnotation(kind, description, process.env.BLOOD_INLINE_PROJECT && modifierLocation());
  info.annotations.push(annotation);
  if (kind === 'skip' || kind === 'fixme') {
    info.expectedStatus = 'skipped';
    throw new SkipSignal(kind, description);
  }
  if (kind === 'fail') {
    info.expectedStatus = 'failed';
  } else if (kind === 'slow') {
    markSlow(info);
  }
}

export function markSlow(info) {
  if (info._slow) return;
  info._slow = true;
  info.timeout *= 3;
  info._notifySlow?.();
}

function shortURL(value) {
  if (value.startsWith('data:')) return 'data:';
  const url = /^https?:/.test(value) && URL.parse(value);
  return url ? url.host + url.pathname + url.search : value;
}

// Keep fixture setup and teardown separate: use() spans the entire test.
async function fixtureOperation(name, action, invoke) {
  const info = getActiveTestContext()?.info;
  if (!info?._reportStep) return invoke();
  const fixture = info._reportStep('fixture', 'Fixture "' + name + '"');
  const api = action && info._reportStep('pw:api', action, fixture.record, null);
  try { return await invoke(); }
  catch (error) { api?.end(error); fixture.end(error); throw error; }
  finally { api?.end(); fixture.end(); }
}

export function createBaseFixturePool(reference = process.env.BLOOD_UPSTREAM_URL) {
  const managedBrowser = captureContexts || reference;
  const defs = {
    browser: managedBrowser ? {
      scope:'worker',
      fn:async ({launchOptions, _launchBrowser}, use) => {
        const browser = await _launchBrowser(launchOptions);
        // The worker outlives individual test.use scopes. Resolve the
        // defaults of the current test at each manual context creation.
        browser._contextDefaults = () => getActiveTestContext()?.info?._contextDefaults;
        try { await use(browser); }
        finally { await browser.close(); }
      },
    } : { scope:'worker', external:true },
    ...(managedBrowser || process.env.BLOOD_INLINE_PROJECT ? {
      launchOptions:{scope:'worker', isOption:true, value:{}},
      _launchBrowser:{scope:'worker', external:true},
    } : {}),
    browserName: { scope: 'worker', external: true },
    contextOptions: { configurable: true, fn: ({}, use) => use({}) },
    actionTimeout: { isOption: true, value: undefined },
    navigationTimeout: { isOption: true, value: undefined },
    trace: { isOption:true, value:'off' },
    screenshot: { isOption:true, value:'off' },
    video: { isOption:true, value:'off' },
    testIdAttribute: { isOption:true, value:'data-testid' },
    ...(captureContexts ? {playwright:{scope:'worker',external:true}, browserType:{scope:'worker',external:true}} : {}),
    ...(process.env.BLOOD_INLINE_PROJECT ? {
      headless:{scope:'worker', configurable:true, fn:({launchOptions}, use) => use(launchOptions.headless ?? true)},
      channel:{scope:'worker', configurable:true, fn:({launchOptions}, use) => use(launchOptions.channel)},
    } : captureLocations ? {headless:{scope:'worker', isOption:true, value:true}} : {}),
    request: {
      scope: 'test',
      fn: async ({ baseURL, extraHTTPHeaders, ignoreHTTPSErrors, proxy, storageState, userAgent }, use) => {
        // This fixture owns a separate cookie jar and never launches a browser.
        const request = await apiRequest.newContext({baseURL, extraHTTPHeaders, ignoreHTTPSErrors, proxy, storageState, userAgent});
        try { await use(request); }
        finally { await request.dispose(); }
      },
    },
    _combinedContextOptions: {
      box: true,
      scope: 'test', auto: managedBrowser ? 'all-hooks-included' : false,
      fn: async ({
        contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors, locateOnlyVisible,
        javaScriptEnabled, permissions, geolocation, storageState, hasTouch, offline, serviceWorkers, httpCredentials, locale, timezoneId,
        userAgent, viewport, screen, deviceScaleFactor, isMobile, actionTimeout, navigationTimeout,
        colorScheme, reducedMotion, contrast, forcedColors, proxy, trace, screenshot,
      }, use, info) => {
        const options = {
          ...contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors, locateOnlyVisible,
          javaScriptEnabled, permissions, geolocation, storageState, hasTouch, offline, serviceWorkers, httpCredentials, locale, timezoneId, userAgent,
          viewport, screen, deviceScaleFactor, isMobile,
          colorScheme, reducedMotion, contrast, forcedColors, proxy,
        };
        if (managedBrowser) info._contextDefaults = {
          options, actionTimeout, navigationTimeout,
          capture: context => info._captures?.start(context, trace, screenshot),
        };
        try { await use(options); }
        finally { if (managedBrowser) delete info._contextDefaults; }
      },
    },
    context: {
      scope: 'test',
      fn: async ({browser, _combinedContextOptions, actionTimeout, navigationTimeout, trace, screenshot, video}, use, info) => {
        const recording = info?._captures?.video(video);
        const context = await fixtureOperation('context', 'Create context', () => browser.newContext(_combinedContextOptions, recording?.options));
        try {
          recording?.follow(context);
          await configureReferenceClock(context);
          if (actionTimeout !== undefined) context.setDefaultTimeout(actionTimeout);
          if (navigationTimeout !== undefined) context.setDefaultNavigationTimeout(navigationTimeout);
          const stop = await info?._captures?.start(context, trace, screenshot);
          try { await use(context); }
          finally { await stop?.(); }
        } finally {
          await fixtureOperation('context', 'Close context', () => context.close());
          await recording?.save();
        }
      },
    },
    page: {
      scope: 'test',
      fn: async ({ context }, use) => {
        const page = await fixtureOperation('page', 'Create page', () => context.newPage());
        const info = activeRun.getStore()?.info;
        if (info?._reportStep) {
          page._apiStep = async (title, params, invoke) => {
            const step = info._reportStep('pw:api', title, activeRun.getStore()?.activeStep);
            if (params) step.record.params = params;
            // The target of an action is shown as its subtitle.
            const target = params?.locator ?? params?.url;
            if (target && title.endsWith(' ' + target)) {
              step.record.title = title.slice(0, -target.length - 1);
              step.record.subtitle = params.url ? shortURL(target) : target;
            }
            try { return await invoke(); }
            catch (error) { step.end(error); throw error; }
            finally { step.end(); }
          };
          const goto = page.goto, setContent = page.setContent;
          page.goto = (url, options) => page._apiStep('Navigate ' + url, {url}, () => goto.call(page, url, options));
          page.setContent = (...args) => page._apiStep('Set content', undefined, () => setContent.apply(page, args));
        }
        try { await use(page); }
        finally {
          if (info?._reportStep) {
            await fixtureOperation('page', undefined, () => { delete page._apiStep; delete page.goto; delete page.setContent; });
          }
        }
      },
    },
  };
  // A named test.use option overrides its contextOptions counterpart, even
  // when its value is false. Resolve through the pool to honor nested scopes.
  for (const option of ['acceptDownloads','locateOnlyVisible','baseURL','extraHTTPHeaders','ignoreHTTPSErrors',
    'javaScriptEnabled','permissions','geolocation','storageState','hasTouch','offline','serviceWorkers','httpCredentials','locale','timezoneId','userAgent',
    'viewport','screen','deviceScaleFactor','isMobile','colorScheme','reducedMotion','contrast','forcedColors','proxy']) {
    defs[option] = {configurable:true, fn: ({contextOptions}, use) => use(contextOptions[option])};
  }
  if (process.env.BLOOD_INLINE_PROJECT)
    defs.bypassCSP = {configurable:true, fn:({contextOptions}, use) => use(contextOptions.bypassCSP)};
  if (reference) {
    for (const key of ['toImpl','toImplInWorkerScope','allowsThirdParty','macVersion','browserType','defaultSameSiteCookieValue','electronMajorVersion','channel','isBidi','isChromium','isWebKit','isFirefox','isMobile','isWebView','isAndroidWebView','isHeadlessShell','isBrowserTest','isMacArm64','isLinuxArm64','isLinuxX64','isChromiumHeadlessShell'])
      defs[key] = {scope:'worker',external:true};
    for (const key of ['httpsServer','proxyServer','socksPort','mode','nodeVersion','isFrozenWebkit','loopback']) defs[key] = {scope:'worker',external:true};
    defs.createUserDataDir = {scope:'test',external:true};
    defs.contextFactory = {scope:'test',fn:async ({browser},use) => {
      const owned = new Set();
      try {
        await use(async options => {
          const context = await browser.newContext(options);
          owned.add(context);
          await configureReferenceClock(context);
          return context;
        });
      } finally { for (const context of owned) await context.close(); }
    }};
    defs.launchPersistent = {scope:'test',fn:async ({createUserDataDir, browserType},use) => {
      let context;
      try {
        await use(async options => {
          if (context) throw Error('can only launch one persistent context');
          const defaults = getActiveTestContext()?.info?._contextDefaults?.options;
          context = await browserType.launchPersistentContext(await createUserDataDir(), {...defaults, ...options});
          return {context, page:context.pages()[0]};
        });
      } finally { await context?.close(); }
    }};
    defs.asset = {scope:'worker',external:true};
    defs.browserVersion = {scope:'worker',external:true};
    defs.browserMajorVersion = {scope:'worker',external:true};
    defs.playwright = { scope: 'worker', external: true };
    defs.trace = { scope: 'worker', external: true };
    defs.video = { scope: 'worker', external: true };
    defs.isAndroid = { scope: 'worker', external: true };
    defs.isElectron = { scope: 'worker', external: true };
    defs.isMac = { scope: 'worker', external: true };
    defs.isLinux = { scope: 'worker', external: true };
    defs.isWindows = { scope: 'worker', external: true };
    defs.platform = { scope: 'worker', external: true };
    defs.headless = { scope: 'worker', external: true };
    defs.server = { scope: 'worker', external: true };
  }
  return FixturePool.createBase(defs);
}

export function buildUpstreamFixtures(engine) {
  const raw = process.env.BLOOD_UPSTREAM_URL;
  if (!raw) return null;
  const browserVersion = JSON.parse(process.env.BLOOD_UPSTREAM_VERSIONS || '{}')[engine];
  const withSlash = raw.endsWith('/') ? raw : raw + '/';
  let emptyPage = withSlash + 'empty.html';
  let crossPrefix = raw;
  try {
    emptyPage = new URL('empty.html', withSlash).href;
    const crossUrl = new URL(withSlash);
    if (crossUrl.hostname === '127.0.0.1') crossUrl.hostname = 'localhost';
    else if (crossUrl.hostname === 'localhost') crossUrl.hostname = '127.0.0.1';
    crossPrefix = raw.endsWith('/') ? crossUrl.href : crossUrl.href.replace(/\/$/, '');
  } catch {
    // Keep raw value when URL parsing fails.
  }
  return {
    video: 'off',
    toImpl: object => object,
    toImplInWorkerScope: object => object,
    allowsThirdParty: engine === 'firefox',
    asset: name => decodeURIComponent(new URL('../.reference/playwright/tests/assets/' + name,import.meta.url).pathname),
    browserVersion, browserMajorVersion: parseInt(browserVersion || '0'),
    get macVersion() { return process.platform === 'darwin' ? parseInt(execFileSync('/usr/bin/sw_vers',['-productVersion'],{encoding:'utf8'})) : 0; },
    defaultSameSiteCookieValue: engine === 'chromium' || (engine === 'webkit' && process.platform === 'linux') ? 'Lax' : 'None',
    channel: undefined, electronMajorVersion: undefined, loopback: undefined,
    isBidi: false, isWebView: false, isMobile: false, isAndroidWebView: false,
    isChromium: engine === 'chromium', isWebKit: engine === 'webkit', isFirefox: engine === 'firefox',
    isBrowserTest: true,
    isMacArm64: process.platform === 'darwin' && process.arch === 'arm64',
    isLinuxArm64: process.platform === 'linux' && process.arch === 'arm64',
    isLinuxX64: process.platform === 'linux' && process.arch === 'x64',
    isHeadlessShell: engine === 'chromium' && process.env.CHROMIUM?.includes('headless-shell'),
    isChromiumHeadlessShell: engine === 'chromium' && process.env.CHROMIUM?.includes('headless-shell'),
    mode:'default', isFrozenWebkit:false, nodeVersion:{major:Number(process.versions.node.split('.')[0])},
    isAndroid: false,
    isElectron: false,
    isMac: process.platform === 'darwin',
    isLinux: process.platform === 'linux',
    isWindows: process.platform === 'win32',
    platform: process.platform,
    browserName: engine,
    headless: true,
    server: {
      PREFIX: raw,
      EMPTY_PAGE: emptyPage,
      CROSS_PROCESS_PREFIX: crossPrefix,
    },
  };
}

// The upstream clock suites select the initial state in their context fixture.
async function configureReferenceClock(context) {
  if (!process.env.BLOOD_UPSTREAM_URL) return;
  const mode = process.env.PW_CLOCK;
  if (mode !== 'frozen' && mode !== 'realtime') return;
  await context.clock.install({time:0});
  if (mode === 'frozen') await context.clock.pauseAt(1000);
}

// Also capture locations in configured projects for file filters and reporters.
function modifierLocation() {
  const site = getCallSites({ sourceMap: true }).find(frame => frame.scriptName !== import.meta.url);
  if (!site) return;
  const file = site.scriptName.startsWith('file:') ? fileURLToPath(site.scriptName) : site.scriptName;
  return {file, line:site.lineNumber, column:site.columnNumber};
}

function registrationSite() {
  const site = getCallSites({ sourceMap: true }).find(frame => frame.scriptName !== import.meta.url);
  return site && { line: site.lineNumber, column: site.columnNumber };
}

const captureLocations = Boolean(process.env.BLOOD_TEST_PROJECT);
const captureContexts = captureLocations || Boolean(process.env.BLOOD_INLINE_PROJECT);
const extensions = new WeakMap();

function createTestType(pool, groups = []) {
  // Reference specs use the short form to override the worker option.
  function inheritLaunchScope(group) {
    if (process.env.BLOOD_UPSTREAM_URL && pool.get('launchOptions')?.scope === 'worker' &&
        typeof group?.launchOptions === 'function')
      return {...group, launchOptions:[group.launchOptions, {scope:'worker'}]};
    return group;
  }

  function registerTest(title, second, third, flags = {}) {
    if (process.env.BLOOD_INLINE_PROJECT && scopes().some(scope => scope.definitionFinished))
      throw Error('Playwright Test did not expect test() to be called here.\n' +
        'You are calling test() from an async test.describe() block. Only sync ones are supported.');
    const parsed = parseTestArgs(title, second, third, {
      allowMissingCallback: Boolean(flags.skip || flags.fixme),
    });
    const fullTitle = [...scopes().map(s => s.title), parsed.title].filter(Boolean).join(' › ');
    if (process.env.BLOOD_INLINE_CONFIG) throw Error('Playwright Test did not expect test() to be called here');
    if (registry.has(fullTitle)) {
      if (!process.env.BLOOD_INLINE_PROJECT || process.env.BLOOD_INLINE_UI_LIST)
        throw new Error('Empty, invalid or duplicate test: ' + fullTitle);
      // Keep loading, so that every duplicate is reported together.
      duplicates.push({title:fullTitle, first:registry.get(fullTitle).location, second:registrationSite()});
      return;
    }
    let deps;
    try { deps = parseFixtureDependencies(parsed.callback, { allowPlaceholder: true }); }
    catch (error) {
      try { checkRegistrationErrors(); }
      catch (fixtures) { throw new Error(error.stack + '\n' + fixtures.message); }
      throw error;
    }
    const entry = {
      title: parsed.title,
      fullTitle,
      callback: parsed.callback,
      deps,
      scopes: [...scopes()],
      pool,
      only: Boolean(flags.only),
      skip: Boolean(flags.skip),
      fixme: Boolean(flags.fixme),
      fail: Boolean(flags.fail),
      tags: parsed.tags,
      locks: parsed.locks,
      annotations: parsed.annotations,
    };
    if (process.env.BLOOD_INLINE_PROJECT || captureLocations) entry.location = registrationSite();
    registry.set(fullTitle, entry);
  }

  function testFn(title, second, third) {
    registerTest(title, second, third);
  }

  testFn._pool = pool;
  extensions.set(testFn, groups);
  // Resolve lazily: snapshot matchers also import the active test context.
  Object.defineProperty(testFn, 'expect', { get: () => expect });

  testFn.only = (title, second, third) => {
    registerTest(title, second, third, { only: true });
  };

  function defineModifierOrTest(kind, extraFlags = {}) {
    const fn = (...args) => {
      const ctx = activeRun.getStore();
      if (ctx) {
        applyRuntimeModifier(kind, args, ctx.info);
        return;
      }
      // The standalone host also accepts pending skip/fixme titles without
      // a body. In a Playwright project a lone string describes a modifier.
      const placeholder = !process.env.BLOOD_INLINE_PROJECT && (kind === 'skip' || kind === 'fixme');
      if (kind !== 'slow' && typeof args[0] === 'string' &&
          (placeholder || typeof args[1] === 'function' || typeof args[2] === 'function')) {
        registerTest(args[0], args[1], args[2], { [kind]: true, ...extraFlags });
        return;
      }
      const callback = typeof args[0] === 'function';
      if (args.length && !args[0]) return;
      const location = process.env.BLOOD_INLINE_PROJECT ? modifierLocation() : undefined;
      scopes().at(-1).modifiers.push({
        ...modifierAnnotation(kind, modifierDescription(args), location),
        condition: callback ? args[0] : true,
        deps: callback ? parseFixtureDependencies(args[0], { allowPlaceholder: true }) : null,
      });
    };
    return fn;
  }

  testFn.skip = defineModifierOrTest('skip');
  testFn.fixme = defineModifierOrTest('fixme');
  testFn.fail = defineModifierOrTest('fail');
  testFn.fail.only = (title, second, third) => {
    registerTest(title, second, third, { fail: true, only: true });
  };
  testFn.fail.skip = (title, second, third) => {
    registerTest(title, second, third, { fail: true, skip: true });
  };
  testFn.slow = defineModifierOrTest('slow');
  testFn.abort = message => {
    const active = getActiveTestContext();
    if (!active) throw Error('test.abort() can only be called inside a test or fixture');
    active.info.annotations.push(modifierAnnotation('abort', message, process.env.BLOOD_INLINE_PROJECT && modifierLocation()));
    throw Error('Test aborted' + (message ? ': ' + message : ''));
  };

  function defineDescribe(flags = {}) {
    return (...args) => {
      const { title, tags, annotations, locks, define } = parseDescribeArgs(args);
      const parent = scopes().at(-1);
      if (flags.mode === 'parallel' && scopes().some(scope => scope.mode === 'serial'))
        throw Error('describe.parallel cannot be nested inside describe.serial');
      const scope = createScope(title, parent, { ...flags, tags, annotations, locks });
      if (process.env.BLOOD_INLINE_PROJECT || captureLocations) scope.location = registrationSite();
      const result = suiteScope.run([...scopes(), scope], define);
      scope.definitionFinished = true;
      if (result?.then)
        pendingSuites.push(Promise.resolve(result).then(
          () => ({status: 'fulfilled'}),
          reason => ({status: 'rejected', reason}),
        ));
    };
  }

  const describe = defineDescribe();
  describe.only = defineDescribe({ only: true });
  describe.skip = defineDescribe({ skip: true });
  describe.fixme = defineDescribe({ fixme: true });

  describe.serial = defineDescribe({ mode: 'serial' });
  describe.serial.only = defineDescribe({ mode: 'serial', only: true });
  describe.serial.skip = defineDescribe({ mode: 'serial', skip: true });
  describe.serial.fixme = defineDescribe({ mode: 'serial', fixme: true });

  describe.parallel = defineDescribe({ mode: 'parallel' });
  describe.parallel.only = defineDescribe({ mode: 'parallel', only: true });
  describe.parallel.skip = defineDescribe({ mode: 'parallel', skip: true });
  describe.parallel.fixme = defineDescribe({ mode: 'parallel', fixme: true });

  describe.configure = (options = {}) => {
    if (activeRun.getStore()) {
      throw new Error('test.describe.configure() cannot be called inside a test or hook');
    }
    const scope = scopes().at(-1);
    if (options.lock !== undefined) scope.locks.push(...normalizeLocks(options.lock, 'options.lock'));
    if (options.mode !== undefined) {
      if (!VALID_MODES.has(options.mode)) {
        throw new TypeError(`Invalid describe mode: ${String(options.mode)}`);
      }
      if (options.mode === 'parallel' && scopes().slice(0, -1).some(parent => parent.mode === 'serial'))
        throw Error('describe.parallel cannot be nested inside describe.serial');
      scope.mode = options.mode;
    }
    if (options.retries !== undefined) {
      const validCount = n => Number.isInteger(n) && n >= 0;
      const rules = Array.isArray(options.retries) && options.retries.every(rule =>
        validCount(rule?.count) && (rule.condition === undefined || rule.condition instanceof RegExp));
      if (!rules && !validCount(options.retries)) {
        throw new TypeError(`Invalid retries value: ${String(options.retries)}`);
      }
      scope.retries = options.retries;
    }
    if (options.timeout !== undefined) {
      if (typeof options.timeout !== 'number' || options.timeout < 0 || Number.isNaN(options.timeout)) {
        throw new TypeError(`Invalid timeout value: ${String(options.timeout)}`);
      }
      scope.timeout = options.timeout;
    }
  };

  testFn.describe = describe;

  testFn.use = (options = {}) => {
    if (activeRun.getStore()) {
      throw new Error('Playwright Test did not expect test.use() to be called here. test.use() cannot be called inside a test or hook');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('test.use() expects an options object');
    }
    if (process.env.BLOOD_INLINE_PROJECT) setFixtureSite(options, modifierLocation());
    scopes().at(-1).useOverrides.push(inheritLaunchScope(options));
  };

  testFn.extend = (fixtures = {}) => {
    if (extensions.has(fixtures)) throw Error('test.extend() accepts fixture definitions. Did you mean to call mergeTests()?');
    if (process.env.BLOOD_INLINE_PROJECT) setFixtureSite(fixtures, modifierLocation());
    return createTestType(pool.extend(inheritLaunchScope(fixtures)), [...groups, fixtures]);
  };

  testFn.beforeEach = (first, second) => {
    const hook = parseHookArgs(first, second, 'beforeEach');
    scopes().at(-1).beforeEach.push({ ...hook, pool });
  };
  testFn.afterEach = (first, second) => {
    const hook = parseHookArgs(first, second, 'afterEach');
    scopes().at(-1).afterEach.push({ ...hook, pool });
  };
  testFn.beforeAll = (first, second) => {
    const hook = parseHookArgs(first, second, 'beforeAll');
    scopes().at(-1).beforeAll.push({ ...hook, pool });
  };
  testFn.afterAll = (first, second) => {
    const hook = parseHookArgs(first, second, 'afterAll');
    scopes().at(-1).afterAll.push({ ...hook, pool });
  };

  testFn.info = () => {
    const ctx = activeRun.getStore();
    if (!ctx) throw new Error('test.info() can only be called while test is running');
    return ctx.info;
  };

  testFn.setTimeout = (timeout) => {
    if (typeof timeout !== 'number' || timeout < 0 || Number.isNaN(timeout)) {
      throw new TypeError(`Invalid timeout value: ${String(timeout)}`);
    }
    const ctx = activeRun.getStore();
    if (ctx) {
      ctx.info.setTimeout(timeout);
    } else {
      scopes().at(-1).timeout = timeout;
    }
  };

  const step = async (title, body, options = {}) => {
    if (typeof title !== 'string' || typeof body !== 'function') {
      throw new TypeError('test.step(title, body) expects a string title and function body');
    }
    const ctx = activeRun.getStore();
    const stepStack = ctx?.steps ?? [];
    const now = performance.now();
    const boxes = options.box && ctx?.info?._boxError;
    let boxedStack;
    const record = ctx?.info?._steps && {title, ...(options.params && {params:options.params}),
      ...(options.subtitle !== undefined && {subtitle:options.subtitle})};
    const softBefore = ctx?.info?.errors?.length ?? 0;
    if (record) {
      const parent = ctx.activeStep ?? ctx.info._phase;
      const children = parent ? parent.steps ??= [] : ctx.info._steps;
      if (ctx.info._captures) Object.assign(record, {startTime:new Date(),
        location:ctx.info._userLocation?.() ?? modifierLocation()});
      children.push(record);
      ctx.info._stepBoundary?.(record, 'begin');
    }
    const titlePath = [...(ctx?.info?.titlePath || []), ...stepStack, title];
    const stepInfo = {
      titlePath,
      annotations:[],
      skip(condition = true, description) {
        if (condition) throw new StepSkipSignal(description);
      },
      attach(name, attachmentOptions) {
        if (ctx?.info) return ctx.info._attachToStep ?
          ctx.info._attachToStep(name, attachmentOptions) : ctx.info.attach(name, attachmentOptions);
      },
    };
    let timer;
    try {
      // Yield first: the stack then names the callers which await this step,
      // and parallel steps do not become one another's parents.
      const work = (async () => {
        await null;
        const stack = (boxes || record?.location && ctx.info._userLocation) && new Error().stack;
        // A boxed step reports the caller of the function which declared it.
        if (record && options.location) record.location = options.location;
        else if (record?.location && stack)
          record.location = ctx.info._userLocation?.(stack, options.box ? 1 : 0) ?? record.location;
        if (boxes) boxedStack = stack;
        // Awaiting here keeps this step in the async stacks of nested steps.
        return await (ctx ? activeRun.run({...ctx, steps:[...stepStack, title], activeStep:record,
          boxedStack:boxedStack ?? ctx.boxedStack}, () => body(stepInfo)) : body(stepInfo));
      })();
      if (options.timeout && options.timeout > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`Step timeout of ${options.timeout}ms exceeded.`);
            error.name = 'TimeoutError';
            reject(error);
          }, options.timeout);
        });
        return await Promise.race([work, timeoutPromise]);
      }
      return await work;
    } catch (error) {
      if (error instanceof StepSkipSignal) {
        stepInfo.annotations.push({type:'skip', ...(error.description !== undefined && {description:error.description})});
        return undefined;
      }
      if (boxedStack) ctx.info._boxError(error, boxedStack);
      if (record) record.error = ctx.info._reportError?.(error) ?? {message:String(error)};
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (record) {
        // Soft assertions fail every step which encloses them.
        const soft = ctx.info.errors?.[softBefore];
        if (soft && boxedStack) ctx.info._boxError(soft, boxedStack);
        if (soft && !record.error) record.error = ctx.info._reportError?.(soft) ?? {message:String(soft)};
        if (stepInfo.annotations.length) record.annotations = stepInfo.annotations;
        record.duration = Math.ceil(performance.now() - now);
        ctx.info._stepBoundary?.(record, 'end');
      }
    }
  };
  step.skip = async (title, body, options = {}) => {
    if (typeof title !== 'string' || typeof body !== 'function') {
      throw new TypeError('test.step.skip(title, body) expects a string title and function body');
    }
    await step(title, info => info.skip(), options);
  };
  testFn.step = step;

  return testFn;
}

// A fixture package can supply its own server, browser and worker options.
export const _baseTest = createTestType(FixturePool.createBase());
// The pinned outer runner supplies page/context, but declares its own server.
export const _stableTest = createTestType(createBaseFixturePool(false));
export const test = createTestType(createBaseFixturePool());
export default test;

export function mergeTests(...tests) {
  const unique = new Set();
  for (const candidate of tests) {
    const groups = extensions.get(candidate);
    if (!groups) throw Error('mergeTests() expects test functions. Did you mean to call test.extend() with fixtures instead?');
    for (const group of groups) unique.add(group);
  }
  let merged = tests.includes(_baseTest) ? _baseTest : test;
  for (const group of unique) merged = merged.extend(group);
  return merged;
}

export function listTitles() {
  const entries = [...registry.values()];
  const hasOnly = entries.some(entry => entry.only || entry.scopes.some(s => s.only));
  const selected = hasOnly
    ? entries.filter(entry => entry.only || entry.scopes.some(s => s.only))
    : entries;
  return selected.map(entry => entry.fullTitle);
}

export function getEffectivePool(entry, options) {
  const useGroups = entry.scopes.flatMap(scope => scope.useOverrides);
  return entry.pool.withOptions(options).withUses(useGroups);
}

export function getScopePool(hookPool, scopesUpTo, options) {
  const useGroups = scopesUpTo.flatMap(scope => scope.useOverrides);
  return hookPool.withOptions(options).withUses(useGroups);
}

export function getDeclaredSkip(entry) {
  for (const scope of entry.scopes) {
    if (scope.skip) return { kind: 'skip', description: undefined };
    if (scope.fixme) return { kind: 'fixme', description: undefined };
  }
  if (entry.skip) return { kind: 'skip', description: undefined };
  if (entry.fixme) return { kind: 'fixme', description: undefined };
  for (const scope of entry.scopes) {
    for (const mod of scope.modifiers) {
      if ((mod.type === 'skip' || mod.type === 'fixme') && typeof mod.condition !== 'function' && mod.condition) {
        return { kind: mod.type, description: mod.description };
      }
    }
  }
  return null;
}

export function getDeclaredFail(entry) {
  return entry.fail || entry.scopes.some(scope => scope.fail ||
    scope.modifiers.some(mod => mod.type === 'fail' && mod.condition === true));
}

// Discovery and execution share one ordered list. Never mutate the source
// annotations: retries and repeat-each must each get a fresh copy.
export function declaredAnnotations(entry, file) {
  const annotations = [];
  for (const part of [...entry.scopes, entry]) {
    const location = process.env.BLOOD_INLINE_PROJECT && {file, ...(part.location ?? {line:0, column:0})};
    if (part.mode === 'serial') annotations.push(modifierAnnotation('serial', undefined, location));
    for (const annotation of part.annotations)
      annotations.push({...annotation, ...(location ? {location} : {})});
    for (const type of ['skip', 'fixme', 'fail'])
      if (part[type]) annotations.push(modifierAnnotation(type, undefined, location));
    for (const mod of part.modifiers ?? []) {
      if (mod.condition === true) annotations.push(modifierAnnotation(mod.type, mod.description, mod.location));
    }
  }
  return annotations;
}

export function getScopeTimeout(entry) {
  let timeout = 30000;
  for (const scope of entry.scopes) {
    if (scope.timeout !== undefined) timeout = scope.timeout;
  }
  return timeout;
}

export function getSerialScopes(entry) {
  return entry.scopes.filter(scope => scope.mode === 'serial');
}

export function buildTestInfo(entry, { title, retry, file, browserName }) {
  const annotations = declaredAnnotations(entry, file);
  const tags = [...entry.scopes, entry].flatMap(part => part.tags);
  const declaredFail = getDeclaredFail(entry);
  const titlePath = [...entry.scopes.map(s => s.title).filter(Boolean), entry.title];
  const info = {
    title,
    titlePath,
    file,
    fn: entry.callback,
    retry: Number(retry),
    repeatEachIndex: 0,
    workerIndex: Number(process.env.TEST_WORKER_INDEX || 0),
    parallelIndex: Number(process.env.TEST_PARALLEL_INDEX || 0),
    project: { name: browserName, use: {} },
    config: {},
    timeout: getScopeTimeout(entry),
    expectedStatus: declaredFail ? 'failed' : 'passed',
    status: 'passed',
    duration: 0,
    errors: [],
    error: undefined,
    annotations,
    tags,
    locks: declaredLocks(entry),
    attachments: [],
    snapshotDir: file + '-snapshots',
    snapshotSuffix: process.platform,
    snapshotPath(...segments) {
      return snapshotFile(this, segments);
    },
    _slow: false,
    _startedAt: Date.now(),
    _startedMono: performance.now(),
    async attach(name, options) {
      this.attachments.push(saveAttachment(this, name, options));
    },
    setTimeout(timeout) {
      this.timeout = timeout;
    },
    skip(condition = true, description) {
      applyRuntimeModifier('skip', [condition, description], this);
    },
    fixme(condition = true, description) {
      applyRuntimeModifier('fixme', [condition, description], this);
    },
    fail(condition = true, description) {
      applyRuntimeModifier('fail', [condition, description], this);
    },
    slow(condition = true, description) {
      applyRuntimeModifier('slow', [condition, description], this);
    },
  };
  return info;
}

// Playwright config fragments merge use defaults and projects by name.
export function defineConfig(config, ...fragments) {
  return fragments.reduce((base, extra) => {
    const merged = { ...base, ...extra, use: { ...base.use, ...extra.use }, expect:{...base.expect, ...extra.expect} };
    if (base.webServer || extra.webServer)
      merged.webServer = [base.webServer ?? [], extra.webServer ?? []].flat();
    if (base.projects && extra.projects) {
      merged.projects = base.projects.map(project => {
        const override = extra.projects.find(item => item.name === project.name);
        return override ? {...project, ...override, use:{...project.use, ...override.use}} : project;
      });
      merged.projects.push(...extra.projects.filter(item => !base.projects.some(project => project.name === item.name)));
    }
    return merged;
  }, config);
}
