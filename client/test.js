import { join as joinPath } from 'node:path';
import { getCallSites } from 'node:util';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { FixturePool, parseFixtureDependencies, setFixtureSite, setFixtureContextRunner, checkRegistrationErrors, registrationDependencies } from './fixtures.js';
import { chromium, firefox, webkit, blood, driverScope, request as apiRequest, _android } from './browser-types.js';
import { formatSelectOptions, selectors } from './locators.js';
import { errors } from './errors.js';
import { devices } from './third_party/device-descriptors.js';
import { hooks } from './instrumentation.js';
import { saveAttachment, snapshotFile } from './test-artifacts.js';
import { expect, reportedParams } from './expect.js';
import { projectMode } from './project-mode.js';

export { chromium, firefox, webkit, blood, selectors, errors, devices, _android };
export { apiRequest as request };

export const _electron = {
  async launch(options = {}) {
    const {launchElectron} = await import('./electron.js');
    let executablePath = options.executablePath;
    if (!executablePath) {
      const {createRequire} = await import('node:module');
      const require = createRequire(joinPath(process.cwd(), 'package.json'));
      executablePath = require('electron');
      if (typeof executablePath !== 'string') throw Error('Expected the installed Electron executable');
    }
    const app = await launchElectron(chromium, {...options, executablePath});
    const defaults = getActiveTestContext()?.info?._contextDefaults;
    if (defaults) {
      try { app.stopCapture = await defaults.capture(app.context()); }
      catch (error) { await app.close(); throw error; }
    }
    return app;
  },
};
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

setFixtureContextRunner(runWithTestContext, getActiveTestContext);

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
    if (projectMode && !item.startsWith('@')) throw Error("Tag must start with '@'");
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
  return { title, fn, deps, location:projectMode ? modifierLocation() : undefined };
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
  const annotation = modifierAnnotation(kind, description, projectMode && modifierLocation());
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
  if (typeof value !== 'string') return String(value);
  if (value.startsWith('data:')) return 'data:';
  const url = /^https?:/.test(value) && URL.parse(value);
  return url ? url.host + url.pathname + url.search : value;
}

function truncateString(value, limit = 200) {
  return typeof value === 'string' && value.length > limit ? value.slice(0, limit) + '\u2026' : value;
}

export function _truncateStepParams(value) {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return truncateString(value);
  if (Array.isArray(value)) return value.map(_truncateStepParams);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = _truncateStepParams(v);
    }
    return out;
  }
  return value;
}

function formatLocatorSelector(selector) {
  if (selector && typeof selector === 'object' && typeof selector.toString === 'function') return String(selector);
  const text = String(selector);
  return "locator('" + text.replaceAll('\\', '\\\\').replaceAll("'", "\\'") + "')";
}

// Contexts for API requests can be older than the test which uses them.
const liveRequests = new Set();
export function traceLiveRequests(info) {
  for (const context of liveRequests) info._captures?.traceRequests?.(context);
}

// Settings of the current test apply to every library call it makes.
let headlessDefault;
export function installHooks() {
  const current = () => activeRun.getStore()?.info;
  Object.assign(hooks, {
    launchDefaults: () => headlessDefault === undefined ? {} : {headless:headlessDefault},
    contextDefaults: () => current()?._contextDefaults,
    browserLaunched: browser => { const info = current(); if (info) _instrumentBrowser(browser, info); },
    requestDefaults: () => {
      const defaults = current()?._contextDefaults;
      if (!defaults) return;
      const {baseURL, extraHTTPHeaders, ignoreHTTPSErrors, httpCredentials, proxy, storageState, userAgent} = defaults.options;
      return {baseURL, extraHTTPHeaders, ignoreHTTPSErrors, httpCredentials, proxy, storageState, userAgent,
        timeout:defaults.actionTimeout || undefined};
    },
    requestCreated: context => {
      const info = current();
      liveRequests.add(context);
      info?._captures?.traceRequests?.(context);
      if (info?._reportStep) _instrumentRequest(context, info);
    },
    requestDisposing: context => {
      liveRequests.delete(context);
      current()?._captures?.finishRequests?.(context);
    },
    step: (title, invoke) => {
      const info = current();
      return info ? runApiStep(info, title, undefined, invoke) : invoke();
    },
    currentCall: () => {
      const ctx = activeRun.getStore();
      const step = ctx?.activeStep ?? ctx?.info?._phase;
      if (!step?.stepId) return;
      if (step.category !== 'pw:api' && step.category !== 'expect') return {parent:step.stepId};
      return {id:step.stepId, title:step.title, subtitle:step.subtitle, stack:step.stack,
        apiName:ctx?.activeApiName};
    },
    willPause: options => { if (!options?.__testHookKeepTestTimeout) current()?._clock?.pause(); },
  });
}

// A test that timed out leaves calls behind. Report where each one waits.
export function interruptedCalls(info, reason) {
  const errors = [];
  for (const entry of info?._pendingActions ?? []) {
    if (entry.interrupted) continue;
    // A suite page is still usable in afterAll. Its own close supplies
    // the final error unless a trace or explicit interrupt must freeze it.
    if (entry.suiteContext?._hasSuiteTeardown && !info._captures?.isTracing?.() && !info._abortReason) continue;
    const {subtitle, title} = entry.step.record;
    const target = subtitle && !/^(?:Navigate|GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(title) ? '\nCall log:\n  - waiting for ' + subtitle : '';
    const error = entry.interrupted = Error(entry.apiName + ': ' + reason + target);
    const site = entry.location;
    error.stack = String(error) + (site ? '\n    at ' + site.file + ':' + site.line + ':' + site.column : '');
    entry.step.end(error);
    errors.push(error);
    (info._reported ??= new Set()).add(error);
  }
  return errors;
}

function pickClickParams(locator, options) {
  const params = { locator };
  if (options) {
    for (const key of ['button', 'clickCount', 'modifiers', 'position']) {
      if (options[key] !== undefined) params[key] = options[key];
    }
  }
  return params;
}

function activeStepParent(ctx) {
  const groups = ctx?.info?._tracingGroups;
  if (groups?.length) return groups.at(-1).record;
  return ctx?.activeStep ?? ctx?.info?._phase;
}

function stepAncestry(info, target) {
  if (!info || !target) return null;
  const resolved = info?._stepMap?.get(target) ?? target;
  function find(list, path) {
    for (const s of list) {
      if (s === resolved) return s.category === 'hook' ? null : [...path, s.title];
      if (s.steps?.length) {
        const next = s.category === 'hook' ? path : [...path, s.title];
        const found = find(s.steps, next);
        if (found) return found;
      }
    }
    return null;
  }
  // Some reporters place nested expect steps in the capture tree only.
  // Resolve by object identity in each tree, never by a repeated title.
  return find(info._stepTracker ?? [], []) ?? find(info._steps ?? [], []);
}

const instrumented = new WeakSet();

function runApiStep(info, title, params, invoke, apiName, suiteContext) {
  const ctx = activeRun.getStore();
  if (ctx?.inApiStep || !info?._reportStep) return invoke();
  const effectiveInfo = ctx?.info ?? info;
  if (!effectiveInfo._reportStep) return invoke();
  const step = effectiveInfo._reportStep('pw:api', title, activeStepParent(ctx));
  const truncated = params && _truncateStepParams(reportedParams(params));
  if (truncated !== undefined) step.record.params = truncated;
  const target = params?.locator ?? params?.url;
  if (target && title.endsWith(' ' + target)) {
    const rawTitle = title.slice(0, -target.length - 1);
    const fillMatch = /^Fill "(.*)"$/.exec(rawTitle);
    step.record.title = fillMatch ? 'Fill "' + truncateString(fillMatch[1]) + '"' : rawTitle;
    step.record.subtitle = params.url ? shortURL(target) : target;
  }
  const location = effectiveInfo._userLocation?.() ?? modifierLocation();
  if (location && step.record.location === undefined) step.record.location = location;
  const pending = effectiveInfo._pendingActions ??= new Set();
  const pendingEntry = apiName ? { apiName, location, step, suiteContext, ownerStep: ctx?.activeStep } : null;
  if (pendingEntry) pending.add(pendingEntry);
  const nextCtx = ctx ? { ...ctx, activeStep: step.record, activeApiName: apiName, inApiStep: true } : { info: effectiveInfo, steps: [], activeStep: step.record, activeApiName: apiName, inApiStep: true };
  return Promise.resolve()
    .then(() => activeRun.run(nextCtx, invoke))
    .then(value => {
      if (pendingEntry) pending.delete(pendingEntry);
      step.end();
      return value;
    }, error => {
      if (pendingEntry) pending.delete(pendingEntry);
      if (pendingEntry?.interrupted) throw pendingEntry.interrupted;
      if (apiName?.startsWith('apiRequestContext.') && error instanceof Error)
        error.message = error.message.replace(/^fetch: (?=Timeout \d+ms exceeded)/, apiName + ': ');
      if (apiName && error instanceof Error && !error.message.startsWith(apiName + ': ') &&
          (/Target page, context or browser has been closed/.test(error.message) || /^Timeout \d+ms exceeded\./.test(error.message))) {
        error.message = apiName + ': ' + error.message;
      }
      // A retried action has lost its caller by now.
      if (location?.file && error instanceof Error && !error.stack?.includes(location.file + ':'))
        error.stack = (error.stack ?? String(error)) + '\n    at ' + location.file + ':' + location.line + ':' + location.column;
      step.end(error);
      throw error;
    });
}

function captureZone(ctx) {
  if (!ctx) return undefined;
  return { ...ctx, inApiStep: false };
}

export function _instrumentRequest(req, info) {
  if (!req || !info?._reportStep || instrumented.has(req)) return req;
  instrumented.add(req);
  for (const [method, label] of [['get', 'GET'], ['post', 'POST'], ['put', 'PUT'], ['patch', 'PATCH'], ['delete', 'DELETE'], ['head', 'HEAD'], ['fetch', 'FETCH']]) {
    if (typeof req[method] !== 'function') continue;
    const orig = req[method].bind(req);
    req[method] = (url, options) => {
      const urlStr = typeof url === 'string' ? url : url?.url?.() ?? String(url);
      const verb = method === 'fetch' ? (options?.method?.toUpperCase() ?? 'GET') : label;
      return runApiStep(info, verb + ' ' + urlStr, { url: urlStr }, () => orig(url, options), 'apiRequestContext.' + method);
    };
  }
  return req;
}

function instrumentRoute(route, info) {
  if (!route || instrumented.has(route) || typeof route.fetch !== 'function') return route;
  instrumented.add(route);
  const origFetch = route.fetch.bind(route);
  route.fetch = options => {
    const req = route.request?.();
    const urlStr = options?.url ?? req?.url?.() ?? '';
    const verb = (options?.method ?? req?.method?.() ?? 'GET').toUpperCase();
    return runApiStep(info, verb + ' ' + urlStr, { url: urlStr }, () => origFetch(options), 'route.fetch');
  };
  return route;
}

export function _instrumentPage(page, info, { ownsContext = false } = {}) {
  if (!page || !info?._reportStep || instrumented.has(page)) return page;
  instrumented.add(page);
  const saved = new Map();
  const wrap = (obj, key, fn) => {
    if (!obj || typeof obj[key] !== 'function') return;
    const orig = obj[key];
    saved.set([obj, key], orig);
    obj[key] = fn(orig);
  };
  const suiteContext = info._allHook === 'beforeAll' ? page.context?.() : undefined;
  const pageStep = (title, params, invoke, apiName) => runApiStep(info, title, params, invoke, apiName, suiteContext);
  page._apiStep = pageStep;
  wrap(page, 'goto', orig => (url, options) =>
    pageStep('Navigate ' + url, { url }, () => orig.call(page, url, options), 'page.goto'));
  wrap(page, 'setContent', orig => (...args) =>
    pageStep('Set content', undefined, () => orig.apply(page, args), 'page.setContent'));
  wrap(page, 'content', orig => (...args) =>
    pageStep('Get content', undefined, () => orig.apply(page, args), 'page.content'));
  wrap(page, 'click', orig => (selector, options) => {
    const loc = formatLocatorSelector(selector);
    return pageStep('Click ' + loc, pickClickParams(loc, options), () => orig.call(page, selector, options), 'page.click');
  });
  wrap(page, 'dblclick', orig => (selector, options) => {
    const loc = formatLocatorSelector(selector);
    return pageStep('Double click ' + loc, { locator: loc }, () => orig.call(page, selector, options), 'page.dblclick');
  });
  wrap(page, 'fill', orig => (selector, value, options) => {
    const loc = formatLocatorSelector(selector);
    const val = String(value);
    return pageStep('Fill ' + JSON.stringify(val) + ' ' + loc, { locator: loc, value: val }, () => orig.call(page, selector, value, options), 'page.fill');
  });
  wrap(page, 'press', orig => (selector, key, options) => {
    const loc = formatLocatorSelector(selector);
    const k = String(key);
    return pageStep('Press ' + JSON.stringify(k) + ' ' + loc, { locator: loc, key: k }, () => orig.call(page, selector, key, options), 'page.press');
  });
  wrap(page, 'selectOption', orig => (selector, values, options) => {
    const loc = formatLocatorSelector(selector);
    return pageStep('Select option ' + loc, { locator: loc, options: formatSelectOptions(values) }, () => orig.call(page, selector, values, options), 'page.selectOption');
  });
  wrap(page, 'dispatchEvent', orig => (selector, type, init, options) => {
    const loc = formatLocatorSelector(selector);
    const t = String(type);
    return pageStep('Dispatch ' + JSON.stringify(t) + ' ' + loc, { locator: loc, type: t }, () => orig.call(page, selector, type, init, options), 'page.dispatchEvent');
  });
  wrap(page, 'dragAndDrop', orig => (source, target, options) =>
    pageStep('Drag and drop', { source: formatLocatorSelector(source), target: formatLocatorSelector(target) }, () => orig.call(page, source, target, options), 'page.dragAndDrop'));
  wrap(page, 'setViewportSize', orig => (size, ...rest) =>
    pageStep('Set viewport size', size ? { width: size.width, height: size.height } : undefined, () => orig.call(page, size, ...rest), 'page.setViewportSize'));
  wrap(page, 'evaluate', orig => (...args) =>
    pageStep('Evaluate', undefined, () => orig.apply(page, args), 'page.evaluate'));
  wrap(page, 'waitForTimeout', orig => ms =>
    pageStep('Wait for timeout', undefined, () => orig.call(page, ms), 'page.waitForTimeout'));
  wrap(page, 'waitForNavigation', orig => options =>
    pageStep('Wait for navigation', undefined, () => orig.call(page, options), 'page.waitForNavigation'));
  wrap(page, 'waitForSelector', orig => (selector, options) => {
    const loc = formatLocatorSelector(selector);
    const params = { locator: loc, ...(options?.state !== undefined && { state: options.state }) };
    return pageStep('Wait for selector ' + loc, params, () => orig.call(page, selector, options), 'page.waitForSelector');
  });
  wrap(page, 'waitForEvent', orig => (event, optionsOrPredicate) => {
    const captured = captureZone(activeRun.getStore());
    const wrapped = typeof optionsOrPredicate === 'function'
      ? (...args) => captured ? activeRun.run(captured, () => optionsOrPredicate(...args)) : optionsOrPredicate(...args)
      : optionsOrPredicate && typeof optionsOrPredicate.predicate === 'function'
        ? { ...optionsOrPredicate, predicate: (...args) => captured ? activeRun.run(captured, () => optionsOrPredicate.predicate(...args)) : optionsOrPredicate.predicate(...args) }
        : optionsOrPredicate;
    return pageStep('Wait for event ' + JSON.stringify(String(event)), undefined, () => orig.call(page, event, wrapped), 'page.waitForEvent');
  });
  wrap(page, 'waitForResponse', orig => (urlOrPredicate, options) => {
    const captured = captureZone(activeRun.getStore());
    const wrapped = typeof urlOrPredicate === 'function'
      ? (...args) => captured ? activeRun.run(captured, () => urlOrPredicate(...args)) : urlOrPredicate(...args)
      : urlOrPredicate;
    return pageStep('Wait for event "response"', undefined, () => orig.call(page, wrapped, options), 'page.waitForResponse');
  });
  wrap(page, 'waitForRequest', orig => (urlOrPredicate, options) => {
    const captured = captureZone(activeRun.getStore());
    const wrapped = typeof urlOrPredicate === 'function'
      ? (...args) => captured ? activeRun.run(captured, () => urlOrPredicate(...args)) : urlOrPredicate(...args)
      : urlOrPredicate;
    return pageStep('Wait for event "request"', undefined, () => orig.call(page, wrapped, options), 'page.waitForRequest');
  });
  wrap(page, 'route', orig => (url, handler, options) => {
    const captured = captureZone(activeRun.getStore());
    const wrapped = typeof handler === 'function'
      ? (route, request) => {
          instrumentRoute(route, info);
          return captured ? activeRun.run(captured, () => handler(route, request)) : handler(route, request);
        }
      : handler;
    return orig.call(page, url, wrapped, options);
  });
  wrap(page, 'close', orig => options => {
    const title = ownsContext || page._ownsContext ? 'Close context' : 'Close page';
    return pageStep(title, undefined, () => orig.call(page, options), 'page.close');
  });
  if (page.keyboard) {
    wrap(page.keyboard, 'type', orig => (text, options) => {
      const t = String(text);
      return pageStep('Type ' + JSON.stringify(t), { text: t }, () => orig.call(page.keyboard, text, options), 'keyboard.type');
    });
  }
  if (page.mouse) {
    wrap(page.mouse, 'move', orig => (x, y, options) =>
      pageStep('Mouse move', { x, y }, () => orig.call(page.mouse, x, y, options), 'mouse.move'));
    wrap(page.mouse, 'wheel', orig => (deltaX, deltaY) =>
      pageStep('Mouse wheel', { deltaX, deltaY }, () => orig.call(page.mouse, deltaX, deltaY), 'mouse.wheel'));
  }
  if (page.request) _instrumentRequest(page.request, info);
  page._restoreApiSteps = () => {
    delete page._apiStep;
    delete page._restoreApiSteps;
    for (const [[obj, key], orig] of saved) {
      obj[key] = orig;
    }
    instrumented.delete(page);
  };
  return page;
}

export function _instrumentContext(context, info) {
  if (!context || !info?._reportStep || instrumented.has(context)) return context;
  instrumented.add(context);
  if (context.tracing) {
    if (typeof context.tracing.group === 'function') {
      const origGroup = context.tracing.group.bind(context.tracing);
      context.tracing.group = async (name, options) => {
        const ctx = activeRun.getStore();
        const effectiveInfo = ctx?.info ?? info;
        const step = effectiveInfo._reportStep?.('pw:api', 'Trace ' + JSON.stringify(String(name)), activeStepParent(ctx));
        if (step) (effectiveInfo._tracingGroups ??= []).push(step);
        return origGroup(name, options);
      };
    }
    if (typeof context.tracing.groupEnd === 'function') {
      const origGroupEnd = context.tracing.groupEnd.bind(context.tracing);
      context.tracing.groupEnd = async () => {
        const ctx = activeRun.getStore();
        const effectiveInfo = ctx?.info ?? info;
        const step = effectiveInfo._tracingGroups?.pop();
        try { return await origGroupEnd(); }
        finally { step?.end(); }
      };
    }
  }
  if (typeof context.newPage === 'function') {
    const origNewPage = context.newPage.bind(context);
    context.newPage = async (...args) => {
      const page = await origNewPage(...args);
      return _instrumentPage(page, getActiveTestContext()?.info ?? info, { ownsContext: false });
    };
  }
  return context;
}

export function _instrumentBrowser(browser, info) {
  if (!browser || !info?._reportStep || instrumented.has(browser)) return browser;
  instrumented.add(browser);
  if (typeof browser.newPage === 'function') {
    const origNewPage = browser.newPage.bind(browser);
    browser.newPage = async (...args) => {
      const activeInfo = getActiveTestContext()?.info ?? info;
      const page = await runApiStep(activeInfo, 'Create page', undefined, () => origNewPage(...args), 'browser.newPage');
      page._ownsContext = true;
      return _instrumentPage(page, activeInfo, { ownsContext: true });
    };
  }
  if (typeof browser.newContext === 'function') {
    const origNewContext = browser.newContext.bind(browser);
    browser.newContext = async (...args) => {
      const activeInfo = getActiveTestContext()?.info ?? info;
      const context = await origNewContext(...args);
      return _instrumentContext(context, activeInfo);
    };
  }
  return browser;
}

// What a test sees for an option that nobody has set.
const optionDefaults = {acceptDownloads:true, hasTouch:false, ignoreHTTPSErrors:false, isMobile:false, javaScriptEnabled:true,
  locateOnlyVisible:false, offline:false, serviceWorkers:'allow'};

const closeReason = info => info?.status === 'timedOut' ? 'Test timeout of ' + info.timeout + 'ms exceeded.' : undefined;

// A fixture can end long after the hook that asked for it.
function openStep(info) {
  const step = getActiveTestContext()?.activeStep;
  return step && step.duration === undefined ? step : info._phase;
}

// A debugger or the inspector stops the clock of the running test.
function watchPauses(context, info) {
  const {debugger:dbg} = context;
  if (!dbg?.on || !info?._clock) return;
  const changed = () => dbg.pausedDetails() ? info._clock.pause() : info._clock.resume();
  dbg.on('pausedstatechanged', changed);
}

// Keep fixture setup and teardown separate: use() spans the entire test.
async function fixtureOperation(name, action, invoke) {
  const info = getActiveTestContext()?.info;
  if (!info?._reportStep) return invoke();
  const fixture = info._reportStep('fixture', 'Fixture "' + name + '"', openStep(info));
  const api = action && info._reportStep('pw:api', action, fixture.record, null);
  const step = (api ?? fixture).record;
  const ctx = activeRun.getStore();
  try { return await (step ? activeRun.run({...ctx, activeStep:step}, invoke) : invoke()); }
  catch (error) { api?.end(error); fixture.end(error); throw error; }
  finally { api?.end(); fixture.end(); }
}

export function createBaseFixturePool(reference = process.env.BLOOD_UPSTREAM_URL) {
  const managedBrowser = projectMode || reference;
  const defs = {
    browser: managedBrowser ? {
      scope:'worker',
      fn:async ({launchOptions, headless, browserName, _launchBrowser}, use) => {
        const browser = await _launchBrowser(projectMode && headless !== undefined ? {...launchOptions, headless} : launchOptions, browserName);
        // The worker outlives individual test.use scopes. Resolve the
        // defaults of the current test at each manual context creation.
        browser._contextDefaults = () => getActiveTestContext()?.info?._contextDefaults;
        const activeInfo = getActiveTestContext()?.info;
        if (activeInfo?._reportStep) _instrumentBrowser(browser, activeInfo);
        try { await use(browser); }
        finally { await browser.close(); }
      },
    } : { scope:'worker', external:true },
    ...(managedBrowser || projectMode ? {
      launchOptions:{scope:'worker', isOption:true, value:{}},
      _launchBrowser:{scope:'worker', external:true},
    } : {}),
    ...(projectMode ? {
      defaultBrowserType:{scope:'worker', isOption:true, value:'chromium'},
      browserName:{scope:'worker', configurable:true, fn:({defaultBrowserType}, use) => use(defaultBrowserType)},
    } : {browserName: { scope: 'worker', external: true }}),
    reuseContext:{scope:'worker', isOption:true, value:false},
    contextOptions: { configurable: true, fn: ({}, use) => use({}) },
    // Browsers which a test starts itself follow the project as well.
    ...(projectMode ? {_launchDefaults:{scope:'worker', auto:true, box:true, fn:async ({headless}, use) => {
      headlessDefault = headless;
      try { await use(); }
      finally { headlessDefault = undefined; }
    }}} : {}),
    actionTimeout: { isOption: true, value: projectMode ? 0 : undefined },
    navigationTimeout: { isOption: true, value: projectMode ? 0 : undefined },
    trace: { isOption:true, value:'off' },
    screenshot: { isOption:true, value:'off' },
    video: { isOption:true, value:'off' },
    testIdAttribute: { isOption:true, value:'data-testid' },
    ...(projectMode ? {playwright:{scope:'worker',external:true}, browserType:{scope:'worker',external:true}} : {}),
    ...(projectMode ? {
      headless:{scope:'worker', configurable:true, fn:({launchOptions}, use) => use(launchOptions.headless ?? true)},
      channel:{scope:'worker', configurable:true, fn:({launchOptions}, use) => use(launchOptions.channel)},
    } : {}),
    request: {
      scope: 'test',
      fn: async ({ baseURL, clientCertificates, extraHTTPHeaders, ignoreHTTPSErrors, proxy, storageState, userAgent, actionTimeout }, use, info) => {
        // This fixture owns a separate cookie jar and never launches a browser.
        const request = await fixtureOperation('request', 'Create request context', async () => {
          const { createRequestContext } = await import('./api.js');
          return createRequestContext({baseURL, clientCertificates, extraHTTPHeaders, ignoreHTTPSErrors, proxy, storageState, userAgent, timeout:actionTimeout || undefined});
        });
        if (info?._reportStep) _instrumentRequest(request, info);
        try { await use(request); }
        finally {
          const reason = info?._allHook === 'beforeAll' ? [
            'Fixture { request } from beforeAll cannot be reused in a test.',
            '  - Recommended fix: use a separate { request } in the test.',
            '  - Alternatively, manually create APIRequestContext in beforeAll and dispose it in afterAll.',
            'See https://playwright.dev/docs/api-testing#sending-api-requests-from-ui-tests for more details.',
          ].join('\n') : undefined;
          await fixtureOperation('request', undefined, () => request.dispose({reason}));
        }
      },
    },
    _combinedContextOptions: {
      box: true,
      scope: 'test', auto: managedBrowser ? 'all-hooks-included' : false,
      fn: async ({
        contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors, locateOnlyVisible,
        javaScriptEnabled, bypassCSP, permissions, geolocation, storageState, hasTouch, offline, serviceWorkers, httpCredentials, locale, timezoneId,
        userAgent, viewport, screen, deviceScaleFactor, isMobile, actionTimeout, navigationTimeout,
        colorScheme, reducedMotion, contrast, forcedColors, proxy, clientCertificates, trace, screenshot,
      }, use, info) => {
        const options = {
          ...contextOptions, acceptDownloads, baseURL, extraHTTPHeaders, ignoreHTTPSErrors, locateOnlyVisible,
          javaScriptEnabled, bypassCSP, permissions, geolocation, storageState, hasTouch, offline, serviceWorkers, httpCredentials, locale, timezoneId, userAgent,
          viewport, screen, deviceScaleFactor, isMobile,
          colorScheme, reducedMotion, contrast, forcedColors, proxy, clientCertificates,
        };
        if (managedBrowser) info._contextDefaults = {
          options, actionTimeout:actionTimeout || 0, navigationTimeout:navigationTimeout || 0, trace,
          capture: context => {
            watchPauses(context, info);
            return info._captures?.start(context, trace, screenshot);
          },
        };
        if (managedBrowser) info._captures?.configure(trace);
        try { await use(options); }
        finally { if (managedBrowser) delete info._contextDefaults; }
      },
    },
    context: {
      scope: 'test',
      fn: async ({browser, _combinedContextOptions, actionTimeout, navigationTimeout, trace, screenshot, video, reuseContext}, use, info) => {
        if (info?._allHook) throw Error([
          `"context" and "page" fixtures are not supported in "${info._allHook}" since they are created on a per-test basis.`,
          'If you would like to reuse a single page between tests, create context manually with browser.newContext(). See https://aka.ms/playwright/reuse-page for details.',
          'If you would like to configure your page before each test, do that in beforeEach hook instead.',
        ].join('\n'));
        const recording = info?._captures?.video(video);
        if ((reuseContext || process.env.PW_TEST_REUSE_CONTEXT) && (video?.mode ?? video ?? 'off') === 'off') {
          const context = await fixtureOperation('context', undefined, () => browser._newWorkerContextForReuse(_combinedContextOptions));
          if (info?._reportStep) _instrumentContext(context, info);
          try {
            context.setDefaultTimeout(actionTimeout || 0);
            context.setDefaultNavigationTimeout(navigationTimeout || 0);
            watchPauses(context, info);
            await info?._captures?.start(context, trace, screenshot);
            await use(context);
          } finally {
            while (info?._tracingGroups?.length) info._tracingGroups.pop().end();
            await fixtureOperation('context', undefined, () => browser._releaseReusedContext(closeReason(info)));
          }
          return;
        }
        const withPage = Boolean(info?._pageOnly && !recording && trace === 'off' && screenshot === 'off' && !info?._reportStep && !process.env.BLOOD_UPSTREAM_REFERENCE);
        const context = await fixtureOperation('context', 'Create context', () => browser.newContext(_combinedContextOptions, recording?.options, withPage));
        if (info?.project && !browser._tracesDir)
          Object.defineProperty(context, '_tracesDir', {get:() => info.project.outputDir && joinPath(info.project.outputDir, '.playwright-artifacts-' + info.workerIndex, 'traces')});
        if (info?._reportStep) _instrumentContext(context, info);
        try {
          recording?.follow(context);
          await configureReferenceClock(context);
          // The test timeout bounds actions which have no timeout of their own.
          context.setDefaultTimeout(actionTimeout || 0);
          context.setDefaultNavigationTimeout(navigationTimeout || 0);
          await recording?.showTitles?.(context);
          watchPauses(context, info);
          const stop = await info?._captures?.start(context, trace, screenshot);
          try { await use(context); }
          finally { await stop?.(); }
        } finally {
          while (info?._tracingGroups?.length) info._tracingGroups.pop().end();
          await fixtureOperation('context', 'Close context', () => context.close({reason:closeReason(info)}));
          await recording?.save();
        }
      },
    },
    page: {
      scope: 'test',
      fn: async ({ context }, use) => {
        // A reused or precreated context already has its page.
        const existing = context._reused ? context.pages()[0] : context._precreatedPage;
        if (context._precreatedPage) {
          context._precreatedPage = undefined;
          await existing._bindingSetup;
        }
        const page = await fixtureOperation('page', existing ? undefined : 'Create page', () => existing ?? context.newPage());
        const info = activeRun.getStore()?.info;
        if (info?._reportStep) _instrumentPage(page, info, { ownsContext: false });
        try { await use(page); }
        finally {
          if (info?._reportStep) {
            await fixtureOperation('page', undefined, () => page._restoreApiSteps?.());
          }
        }
      },
    },
  };
  // A named test.use option overrides its contextOptions counterpart, even
  // when its value is false. Resolve through the pool to honor nested scopes.
  for (const option of ['acceptDownloads','locateOnlyVisible','baseURL','extraHTTPHeaders','ignoreHTTPSErrors',
    'javaScriptEnabled','permissions','geolocation','storageState','hasTouch','offline','serviceWorkers','httpCredentials','locale','timezoneId','userAgent',
    'viewport','screen','deviceScaleFactor','isMobile','colorScheme','reducedMotion','contrast','forcedColors','proxy','clientCertificates']) {
    const fallback = projectMode ? optionDefaults[option] : undefined;
    defs[option] = {configurable:true, fn: ({contextOptions}, use) => use(contextOptions[option] === undefined ? fallback : contextOptions[option])};
  }
  defs.bypassCSP = {configurable:true, fn:({contextOptions}, use) => use(contextOptions.bypassCSP ?? (projectMode ? false : undefined))};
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
    defs.pageWithHar = {scope:'test',fn:async ({contextFactory},use,testInfo) => {
      await use(async ({outputPath = 'test.har', ...options} = {}) => {
        const path = testInfo.outputPath(outputPath);
        const context = await contextFactory({recordHar:{...options, path}, ignoreHTTPSErrors:true});
        const page = await context.newPage();
        return {context, page, getLog:async () => {
          await context.close();
          const {readFile} = await import('node:fs/promises');
          return JSON.parse(await readFile(path, 'utf8')).log;
        }};
      });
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
  // Upstream specs choose their Firefox expectations for names they do not know.
  if (engine === 'blood') engine = 'chromium';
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
    toImplInWorkerScope: (object = driverScope) => object,
    allowsThirdParty: engine === 'firefox',
    asset: name => fileURLToPath(new URL('../.reference/playwright/tests/assets/' + name, import.meta.url)),
    browserVersion, browserMajorVersion: parseInt(browserVersion || '0'),
    get macVersion() { return process.platform === 'darwin' ? parseInt(execFileSync('/usr/bin/sw_vers',['-productVersion'],{encoding:'utf8'})) : 0; },
    defaultSameSiteCookieValue: engine === 'chromium' || (engine === 'webkit' && process.platform === 'linux') ? 'Lax' : 'None',
    channel: engine === 'chromium' ? process.env.BLOOD_UPSTREAM_CHANNEL || undefined : undefined,
    electronMajorVersion: undefined, loopback: undefined,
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
    headless: process.env.BLOOD_UPSTREAM_HEADED !== '1',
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

function declarationSite() {
  const site = getCallSites({ sourceMap: true }).find(frame => frame.scriptName !== import.meta.url);
  return site && { file: site.scriptName.startsWith('file:') ? fileURLToPath(site.scriptName) : site.scriptName, line: site.lineNumber, column: site.columnNumber };
}

function registrationSite() {
  const {line, column} = declarationSite() ?? {};
  return line && {line, column};
}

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
    if (projectMode && scopes().some(scope => scope.definitionFinished))
      throw Error('Playwright Test did not expect test() to be called here.\n' +
        'You are calling test() from an async test.describe() block. Only sync ones are supported.');
    const parsed = parseTestArgs(title, second, third, {
      allowMissingCallback: Boolean(flags.skip || flags.fixme),
    });
    const fullTitle = [...scopes().map(s => s.title), parsed.title].filter(Boolean).join(' › ');
    if (process.env.BLOOD_INLINE_CONFIG) throw Error('Playwright Test did not expect test() to be called here');
    if (registry.has(fullTitle)) {
      if (!projectMode || process.env.BLOOD_INLINE_UI_LIST)
        throw new Error('Empty, invalid or duplicate test: ' + fullTitle);
      // Keep loading, so that every duplicate is reported together.
      duplicates.push({title:fullTitle, first:registry.get(fullTitle).location, second:registrationSite()});
      return;
    }
    const deps = registrationDependencies(parsed.callback, projectMode && declarationSite(), { allowPlaceholder: true });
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
    if (projectMode) {
      // Keep the declaring module distinct from the spec that imported it.
      const site = modifierLocation();
      if (site) {
        entry.declarationFile = site.file;
        entry.location = {line:site.line, column:site.column};
      }
    }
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
      const placeholder = !projectMode && (kind === 'skip' || kind === 'fixme');
      if (kind !== 'slow' && typeof args[0] === 'string' &&
          (placeholder || typeof args[1] === 'function' || typeof args[2] === 'function')) {
        registerTest(args[0], args[1], args[2], { [kind]: true, ...extraFlags });
        return;
      }
      const callback = typeof args[0] === 'function';
      if (args.length && !args[0]) return;
      const location = projectMode ? modifierLocation() : undefined;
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
    active.info.annotations.push(modifierAnnotation('abort', message, projectMode && modifierLocation()));
    throw Error('Test aborted' + (message ? ': ' + message : ''));
  };

  function defineDescribe(flags = {}) {
    return (...args) => {
      const { title, tags, annotations, locks, define } = parseDescribeArgs(args);
      const parent = scopes().at(-1);
      if (flags.mode === 'parallel' && scopes().some(scope => scope.mode === 'serial'))
        throw Error('describe.parallel cannot be nested inside describe.serial');
      const scope = createScope(title, parent, { ...flags, tags, annotations, locks });
      if (projectMode) scope.location = registrationSite();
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
    if (projectMode) setFixtureSite(options, modifierLocation());
    scopes().at(-1).useOverrides.push(inheritLaunchScope(options));
  };

  testFn.extend = (fixtures = {}) => {
    if (extensions.has(fixtures)) throw Error('test.extend() accepts fixture definitions. Did you mean to call mergeTests()?');
    if (projectMode) setFixtureSite(fixtures, modifierLocation());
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
    const callStack = new Error().stack;
    const callerFrame = callStack?.split('\n').find(line =>
      /^\s+at /.test(line) && !line.includes(import.meta.url) && !/\bnode:/.test(line));
    let boxedStack;
    const record = ctx?.info?._steps ? {title, ...(options.params && {params:reportedParams(options.params)}),
      ...(options.subtitle !== undefined && {subtitle:options.subtitle})} : undefined;
    const trackedRecord = ctx?.info?._stepTracker ? { title, steps: [], _tracked: true } : undefined;
    const activeRecord = record ?? trackedRecord;
    const softBefore = ctx?.info?.errors?.length ?? 0;
    if (record) {
      const parent = (ctx.activeStep && !ctx.activeStep._tracked ? ctx.activeStep : null) ?? ctx.info._phase;
      const children = parent ? parent.steps ??= [] : ctx.info._steps;
      ctx.info._identifyStep?.(record, 'test.step');
      if (ctx.info._captures) Object.assign(record, {startTime:new Date(),
        location:ctx.info._userLocation?.() ?? modifierLocation()});
      children.push(record);
      ctx.info._stepBoundary?.(record, 'begin', parent);
    }
    if (trackedRecord) {
      if (record) ctx.info._stepMap?.set(record, trackedRecord);
      const parent = ctx.activeStep ? (ctx.info._stepMap?.get(ctx.activeStep) ?? (ctx.activeStep._tracked ? ctx.activeStep : null)) : null;
      const children = parent ? parent.steps ??= [] : ctx.info._stepTracker;
      children.push(trackedRecord);
    }
    const ancestry = stepAncestry(ctx?.info, ctx?.activeStep);
    const titlePath = [...(ctx?.info?.titlePath || []), ...(ancestry ?? stepStack), title];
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
        if (record?.stepId) {
          const frames = ctx.info._userFrames(stack).slice(options.box ? 1 : 0);
          Object.defineProperty(record, 'stack', {configurable:true, value:options.location ? [options.location] : frames});
        }
        await ctx?.info?._stepObserver?.begin(title);
        if (boxes) boxedStack = stack;
        // Awaiting here keeps this step in the async stacks of nested steps.
        try {
          return await (ctx ? activeRun.run({...ctx, steps:[...stepStack, title], activeStep:activeRecord,
            boxedStack:boxedStack ?? ctx.boxedStack}, () => body(stepInfo)) : body(stepInfo));
        } finally { await ctx?.info?._stepObserver?.end(); }
      })();
      if (options.timeout && options.timeout > 0) {
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`Step timeout of ${options.timeout}ms exceeded.`);
            error.name = 'TimeoutError';
            if (callerFrame) error.stack = error.toString() + '\n' + callerFrame;
            const pending = ctx?.info?._pendingActions;
            if (pending?.size) {
              for (const entry of [...pending]) {
                pending.delete(entry);
                const interrupted = new Error(entry.apiName + ': Test ended.');
                if (entry.location) {
                  interrupted.stack = interrupted.toString() + '\n    at ' + entry.location.file + ':' + entry.location.line + ':' + entry.location.column;
                }
                entry.step.end(interrupted);
                (ctx.info._interruptedStepErrors ??= []).push(interrupted);
              }
            }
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
      else if (!ctx?.boxedStack && callerFrame && error instanceof Error && typeof error.stack === 'string') {
        const site = /([^/\\()\s]+:\d+):\d+\)?$/.exec(callerFrame.trim())?.[1];
        if (!site || !error.stack.includes(site + ':')) error.stack += '\n' + callerFrame;
      }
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
  const planned = entry.planned?.find(({type}) => type === 'skip' || type === 'fixme');
  if (planned) return {kind:planned.type, description:planned.description};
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
  return entry.fail || entry.planned?.some(({type}) => type === 'fail') || entry.scopes.some(scope => scope.fail ||
    scope.modifiers.some(mod => mod.type === 'fail' && mod.condition === true));
}

// Discovery and execution share one ordered list. Never mutate the source
// annotations: retries and repeat-each must each get a fresh copy.
export function declaredAnnotations(entry, file) {
  const annotations = [];
  for (const part of [...entry.scopes, entry]) {
    const location = projectMode && {file, ...(part.location ?? {line:0, column:0})};
    if (part.mode === 'serial') annotations.push(modifierAnnotation('serial', undefined, location));
    for (const annotation of part.annotations)
      annotations.push({...annotation, ...(location ? {location} : {})});
    for (const type of ['skip', 'fixme', 'fail'])
      if (part[type]) annotations.push(modifierAnnotation(type, undefined, location));
    for (const mod of part.modifiers ?? []) {
      if (mod.condition === true) annotations.push(modifierAnnotation(mod.type, mod.description, mod.location));
    }
  }
  // Added by Reporter.preprocess().
  return entry.planned ? [...annotations, ...entry.planned] : annotations;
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
