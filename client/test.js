import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { FixturePool, parseFixtureDependencies } from './fixtures.js';
import { request as apiRequest } from './api.js';

export { chromium, firefox, webkit, selectors, request, errors } from './index.js';
export { expect } from './expect.js';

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
    modifiers: [],
    useOverrides: [],
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
  };
}

let rootScope = createScope('');
let scopes = [rootScope];
export const registry = new Map();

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
  rootScope = createScope('');
  scopes = [rootScope];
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

function normalizeDetails(details) {
  if (details === undefined || details === null) return { tags: [], annotations: [] };
  if (typeof details !== 'object') throw new TypeError('Test details must be an object');
  return {
    tags: normalizeTag(details.tag),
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
    const fullTitle = [...scopes.map(s => s.title), title].filter(Boolean).join(' › ');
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
  return { title, fn, deps };
}

function applyRuntimeModifier(kind, args, info) {
  const condition = args.length === 0 ? true : Boolean(args[0]);
  const description = args.length >= 2 && args[1] !== undefined ? String(args[1]) : undefined;
  if (!condition) return;
  const annotation = description !== undefined ? { type: kind, description } : { type: kind };
  info.annotations.push(annotation);
  if (kind === 'skip' || kind === 'fixme') {
    info.expectedStatus = 'skipped';
    throw new SkipSignal(kind, description);
  }
  if (kind === 'fail') {
    info.expectedStatus = 'failed';
  } else if (kind === 'slow' && !info._slow) {
    info._slow = true;
    info.timeout = info.timeout * 3;
  }
}

export function createBaseFixturePool() {
  const defs = {
    browser: { scope: 'worker', external: true },
    browserName: { scope: 'worker', external: true },
    contextOptions: { fn: ({}, use) => use({}) },
    actionTimeout: { isOption: true, value: undefined },
    navigationTimeout: { isOption: true, value: undefined },
    request: {
      scope: 'test',
      fn: async ({ baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState, userAgent }, use) => {
        // This fixture owns a separate cookie jar and never launches a browser.
        const request = await apiRequest.newContext({baseURL, extraHTTPHeaders, ignoreHTTPSErrors, storageState, userAgent});
        try { await use(request); }
        finally { await request.dispose(); }
      },
    },
    context: {
      scope: 'test',
      fn: async ({
        browser, contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors,
        javaScriptEnabled, permissions, geolocation, storageState, hasTouch, offline, locale, timezoneId,
        userAgent, actionTimeout, navigationTimeout,
      }, use) => {
        const context = await browser.newContext({
          ...contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors,
          javaScriptEnabled, permissions, geolocation, storageState, hasTouch, offline, locale, timezoneId, userAgent,
        });
        try {
          if (actionTimeout !== undefined) context.setDefaultTimeout(actionTimeout);
          if (navigationTimeout !== undefined) context.setDefaultNavigationTimeout(navigationTimeout);
          await use(context);
        } finally {
          await context.close();
        }
      },
    },
    page: {
      scope: 'test',
      fn: async ({ context }, use) => {
        const page = await context.newPage();
        await use(page);
      },
    },
  };
  // A named test.use option overrides its contextOptions counterpart, even
  // when its value is false. Resolve through the pool to honor nested scopes.
  for (const option of ['acceptDownloads','baseURL','extraHTTPHeaders','ignoreHTTPSErrors',
    'javaScriptEnabled','permissions','geolocation','storageState','hasTouch','offline','locale','timezoneId','userAgent']) {
    defs[option] = {fn: ({contextOptions}, use) => use(contextOptions[option])};
  }
  if (process.env.BLOOD_UPSTREAM_URL) {
    for (const key of ['toImpl','macVersion','browserType','defaultSameSiteCookieValue','electronMajorVersion','channel','isBidi','isChromium','isWebKit','isFirefox','isMobile','isWebView','isAndroidWebView','isHeadlessShell','isBrowserTest','isMacArm64','isLinuxArm64','isLinuxX64','isChromiumHeadlessShell'])
      defs[key] = {scope:'worker',external:true};
    for (const key of ['httpsServer','mode','nodeVersion','isFrozenWebkit']) defs[key] = {scope:'worker',external:true};
    defs.contextFactory = {scope:'test',fn:async ({browser},use) => {
      const owned = new Set();
      try {
        await use(async options => {
          const context = await browser.newContext(options);
          owned.add(context);
          return context;
        });
      } finally { for (const context of owned) await context.close(); }
    }};
    defs.asset = {scope:'worker',external:true};
    defs.browserVersion = {scope:'worker',external:true};
    defs.browserMajorVersion = {scope:'worker',external:true};
    defs.playwright = { scope: 'worker', external: true };
    defs.trace = { scope: 'worker', external: true };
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
    toImpl: object => object,
    asset: name => decodeURIComponent(new URL('../.reference/playwright/tests/assets/' + name,import.meta.url).pathname),
    browserVersion, browserMajorVersion: parseInt(browserVersion || '0'),
    get macVersion() { return process.platform === 'darwin' ? parseInt(execFileSync('/usr/bin/sw_vers',['-productVersion'],{encoding:'utf8'})) : 0; },
    defaultSameSiteCookieValue: engine === 'chromium' || (engine === 'webkit' && process.platform === 'linux') ? 'Lax' : 'None',
    channel: undefined, electronMajorVersion: undefined,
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

function createTestType(pool) {
  function registerTest(title, second, third, flags = {}) {
    const parsed = parseTestArgs(title, second, third, {
      allowMissingCallback: Boolean(flags.skip || flags.fixme),
    });
    const fullTitle = [...scopes.map(s => s.title), parsed.title].filter(Boolean).join(' › ');
    if (registry.has(fullTitle)) {
      throw new Error('Empty, invalid or duplicate test: ' + fullTitle);
    }
    const deps = parseFixtureDependencies(parsed.callback, { allowPlaceholder: true });
    const entry = {
      title: parsed.title,
      fullTitle,
      callback: parsed.callback,
      deps,
      scopes: [...scopes],
      pool,
      only: Boolean(flags.only),
      skip: Boolean(flags.skip),
      fixme: Boolean(flags.fixme),
      fail: Boolean(flags.fail),
      tags: parsed.tags,
      annotations: parsed.annotations,
    };
    registry.set(fullTitle, entry);
  }

  function testFn(title, second, third) {
    registerTest(title, second, third);
  }

  testFn._pool = pool;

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
      if (kind !== 'slow' && typeof args[0] === 'string') {
        registerTest(args[0], args[1], args[2], { [kind]: true, ...extraFlags });
        return;
      }
      const scope = scopes.at(-1);
      if (args.length === 0) {
        scope.modifiers.push({ type: kind, condition: true, description: undefined, deps: null });
      } else if (typeof args[0] === 'function') {
        const deps = parseFixtureDependencies(args[0], { allowPlaceholder: true });
        scope.modifiers.push({
          type: kind,
          condition: args[0],
          description: args[1] !== undefined ? String(args[1]) : undefined,
          deps,
        });
      } else {
        scope.modifiers.push({
          type: kind,
          condition: Boolean(args[0]),
          description: args[1] !== undefined ? String(args[1]) : undefined,
          deps: null,
        });
      }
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

  function defineDescribe(flags = {}) {
    return (...args) => {
      const { title, tags, annotations, define } = parseDescribeArgs(args);
      const parent = scopes.at(-1);
      const scope = createScope(title, parent, { ...flags, tags, annotations });
      scopes.push(scope);
      try {
        if (define()?.then) throw new Error('Use a synchronous describe callback');
      } finally {
        scopes.pop();
      }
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
    const scope = scopes.at(-1);
    if (options.mode !== undefined) {
      if (!VALID_MODES.has(options.mode)) {
        throw new TypeError(`Invalid describe mode: ${String(options.mode)}`);
      }
      scope.mode = options.mode;
    }
    if (options.retries !== undefined) {
      if (!Number.isInteger(options.retries) || options.retries < 0) {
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
      throw new Error('test.use() cannot be called inside a test or hook');
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('test.use() expects an options object');
    }
    scopes.at(-1).useOverrides.push(options);
  };

  testFn.extend = (fixtures = {}) => {
    return createTestType(pool.extend(fixtures));
  };

  testFn.beforeEach = (first, second) => {
    const hook = parseHookArgs(first, second, 'beforeEach');
    scopes.at(-1).beforeEach.push({ ...hook, pool });
  };
  testFn.afterEach = (first, second) => {
    const hook = parseHookArgs(first, second, 'afterEach');
    scopes.at(-1).afterEach.push({ ...hook, pool });
  };
  testFn.beforeAll = (first, second) => {
    const hook = parseHookArgs(first, second, 'beforeAll');
    scopes.at(-1).beforeAll.push({ ...hook, pool });
  };
  testFn.afterAll = (first, second) => {
    const hook = parseHookArgs(first, second, 'afterAll');
    scopes.at(-1).afterAll.push({ ...hook, pool });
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
      scopes.at(-1).timeout = timeout;
    }
  };

  const step = async (title, body, options = {}) => {
    if (typeof title !== 'string' || typeof body !== 'function') {
      throw new TypeError('test.step(title, body) expects a string title and function body');
    }
    const ctx = activeRun.getStore();
    const stepStack = ctx ? ctx.steps : [];
    const titlePath = [...(ctx?.info?.titlePath || []), ...stepStack, title];
    const stepInfo = {
      titlePath,
      skip(condition = true, description) {
        if (condition) throw new StepSkipSignal(description);
      },
      attach(name, attachmentOptions) {
        if (ctx?.info) return ctx.info.attach(name, attachmentOptions);
      },
    };
    stepStack.push(title);
    let timer;
    try {
      const work = Promise.resolve().then(() => body(stepInfo));
      if (options.timeout && options.timeout > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Step "${title}" timed out after ${options.timeout}ms`));
          }, options.timeout);
        });
        return await Promise.race([work, timeoutPromise]);
      }
      return await work;
    } catch (error) {
      if (error instanceof StepSkipSignal) return undefined;
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      stepStack.pop();
    }
  };
  step.skip = async (title, body) => {
    if (typeof title !== 'string' || typeof body !== 'function') {
      throw new TypeError('test.step.skip(title, body) expects a string title and function body');
    }
    return undefined;
  };
  testFn.step = step;

  return testFn;
}

export const test = createTestType(createBaseFixturePool());
export default test;

export function listTitles() {
  const entries = [...registry.values()];
  const hasOnly = entries.some(entry => entry.only || entry.scopes.some(s => s.only));
  const selected = hasOnly
    ? entries.filter(entry => entry.only || entry.scopes.some(s => s.only))
    : entries;
  return selected.map(entry => entry.fullTitle);
}

export function getEffectivePool(entry) {
  const useGroups = entry.scopes.flatMap(scope => scope.useOverrides);
  return entry.pool.withUses(useGroups);
}

export function getScopePool(hookPool, scopesUpTo) {
  const useGroups = scopesUpTo.flatMap(scope => scope.useOverrides);
  return hookPool.withUses(useGroups);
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
  for (const scope of entry.scopes) {
    if (scope.fail) return true;
  }
  return Boolean(entry.fail);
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
  const annotations = [];
  const tags = [];
  for (const scope of entry.scopes) {
    annotations.push(...scope.annotations.map(a => ({ ...a })));
    tags.push(...scope.tags);
  }
  annotations.push(...entry.annotations.map(a => ({ ...a })));
  tags.push(...entry.tags);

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
    parallelIndex: 0,
    project: { name: browserName, use: {} },
    config: {},
    timeout: getScopeTimeout(entry),
    expectedStatus: declaredFail ? 'failed' : 'passed',
    status: undefined,
    duration: 0,
    errors: [],
    error: undefined,
    annotations,
    tags,
    attachments: [],
    _slow: false,
    _startedAt: Date.now(),
    attach(name, options = {}) {
      this.attachments.push({ name, ...options });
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
