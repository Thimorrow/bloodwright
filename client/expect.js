import { sep } from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { formatErrorStack } from './errors.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as util from 'node:util';
import { serializeArgument } from './handles.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { getActiveTestContext, runWithTestContext } from './test.js';
import { runLocatorHandlers } from './locator-handlers.js';

function resolveURL(url, base) {
  if (!base) return url;
  try { return new URL(url, base).href; }
  catch { return url; }
}

const lazyRequire = createRequire(import.meta.url);
let matchSnapshotFn, ariaBaselineFn;

const softErrors = new AsyncLocalStorage();
const RETRY_PREFIX = '__blood_expect_retry__:';

// Reporting must not run a getter or toJSON before the matcher sees the value.
function plainParams(value, seen) {
  if (typeof value === 'function') return false;
  if (!value || typeof value !== 'object') return true;
  if (util.types.isProxy(value) || 'toJSON' in value) return false;
  if (seen.has(value)) return true;
  seen.add(value);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype && prototype !== Array.prototype) return false;
  return Object.values(Object.getOwnPropertyDescriptors(value)).every(property =>
    'value' in property && plainParams(property.value, seen));
}

export function reportedParams(params) {
  try {
    if (plainParams(params, new Set())) return JSON.parse(JSON.stringify(params));
  } catch { /* Leave out circular values and BigInts. */ }
}

// Mark groups created here, so that reports can list the failures themselves.
export function groupedErrors(errors, message) {
  return Object.defineProperty(new AggregateError(errors, message), '_grouped', {value:true});
}

export async function withSoftAssertions(callback) {
  const errors = [];
  const state = { errors, info: getActiveTestContext()?.info };
  let result;
  try { result = await softErrors.run(state, callback); }
  catch (error) {
    if (!errors.length) throw error;
    errors.push(error);
  } finally {
    // Stop pending matchers before another test can reuse the same module.
    state.closed = true;
    state.controller?.abort();
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw groupedErrors(errors, errors.length + ' soft assertion failures');
  return result;
}

const states = {
  toBeVisible: ['visible', 'hidden'], toBeHidden: ['hidden'], toBeAttached: ['attached', 'detached'],
  toBeChecked: ['checked'], toBeEnabled: ['enabled', 'disabled'], toBeDisabled: ['disabled'],
  toBeEditable: ['editable', 'readonly'], toBeFocused: ['focused'], toBeEmpty: ['empty'],
  toBeInViewport: ['in.viewport'],
};
const values = {
  toMatchAriaSnapshot: 'aria', toHaveText: 'text', toContainText: 'text', toHaveId: 'id', toHaveClass: 'class',
  toContainClass: 'class', toHaveValue: 'value', toHaveValues: 'values', toHaveRole: 'role',
  toHaveAccessibleName: 'accessible.name', toHaveAccessibleDescription: 'accessible.description',
  toHaveAccessibleErrorMessage: 'accessible.error.message', toHaveTitle: 'title', toHaveURL: 'url',
  toHaveAttribute: 'attribute', toHaveCSS: 'css', toHaveJSProperty: 'property', toHaveCount: 'count',
};
function textMatcher(value, options, normalizeWhiteSpace, matchSubstring) {
  const flags = {normalizeWhiteSpace, matchSubstring, ignoreCase: options?.ignoreCase};
  if (value instanceof RegExp) return {...flags, regexSource: value.source, regexFlags: value.flags};
  if (typeof value !== 'string') throw TypeError('Expected string or regular expression');
  return {...flags, string: value};
}

function callArgFor(key, options) {
  if (key in states) {
    if (key === 'toBeChecked') {
      if (options?.indeterminate) return '{ indeterminate: true }';
      if (options?.checked === false) return '{ checked: false }';
      if (options?.checked === true) return '{ checked: true }';
    }
    return '';
  }
  return 'expected';
}

function unindent(text) {
  const lines = text.split(/\r?\n/);
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines.at(-1).trim()) lines.pop();
  const indent = Math.min(...lines.filter(line => line.trim()).map(line => line.search(/\S/)));
  return lines.map(line => line.slice(indent)).join('\n');
}

function lineDiff(expected, received) {
  const a = expected.split('\n'), b = received.split('\n');
  // Limit cost on large snapshots, retaining the two sides of the comparison.
  const changes = util.diff && a.length + b.length < 2000
    ? util.diff(a, b) : [...a.map(line => [1, line]), ...b.map(line => [-1, line])];
  return {del: changes.filter(([k]) => k === 1).length, add: changes.filter(([k]) => k === -1).length,
    lines: changes.map(([k, t]) => ({k: k === 1 ? '-' : k === -1 ? '+' : '=', t}))};
}

function stateLabel(spec) {
  if (spec.expression !== 'to.be.checked') return spec.expression.slice(6).replaceAll('.', ' ');
  return spec.expectedValue.indeterminate ? 'indeterminate' : spec.expectedValue.checked === false ? 'unchecked' : 'checked';
}

function printable(value, indent) {
  if (value instanceof RegExp) return String(value);
  try { return JSON.stringify(value, null, indent) ?? 'undefined'; }
  catch { return util.inspect(value, {depth:5, customInspect:false}); }
}

function browserFailure(spec, expected, observation, reason, timedOut, callsite) {
  const {matcher: name, isNot, timeout, callArg, page} = spec;
  const locator = page ? '' : observation?.locator ?? spec.locator;
  const state = name in states;
  const isAria = name === 'toMatchAriaSnapshot';
  if (state) expected = stateLabel(spec);
  const missing = observation?.found === false;
  const received = missing || !observation || observation.error ? undefined :
    name === 'toHaveCount' ? observation.count : isAria ? observation.received?.raw :
    observation.hasReceived ? observation.received : undefined;
  const header = 'expect(' + (page ? 'page' : 'locator') + ').' + (isNot ? 'not.' : '') + name + '(' + callArg + ') failed';
  const lines = [header, ''];
  const log = ['Expect "' + (isNot ? 'not ' : '') + name + '"' + (locator ? ' ' + locator : '') + ' with timeout ' + timeout + 'ms'];
  if (locator) log.push('waiting for ' + locator);
  const prefix = isNot ? 'not ' : '';
  const array = !!observation?.diff;
  const pattern = expected instanceof RegExp;
  const substring = spec.expectedText?.[0]?.matchSubstring;
  const showReceived = observation?.found && !observation.error;
  const multiline = isAria && showReceived && (expected.includes('\n') || received?.includes('\n'));
  const propertyDiff = name === 'toHaveJSProperty' && expected && typeof expected === 'object' && received && typeof received === 'object';
  const showDiff = array || multiline || propertyDiff;
  const emptyText = observation?.blocked && !!spec.expectedText;
  const align = (showReceived || emptyText) && !showDiff && !pattern && !substring;
  const pad = align ? '  ' : ' ';
  if (locator) lines.push('Locator:' + pad + locator);
  if (!showDiff) {
    const label = pattern ? 'Expected pattern' : substring ? 'Expected substring' : 'Expected';
    const value = spec.predicate ? 'predicate to ' + (isNot ? 'fail' : 'succeed') :
      prefix + (state ? expected : Array.isArray(expected) ? '[' + expected.map(value => printable(value)).join(', ') + ']' : printable(expected));
    lines.push(label + ': ' + value);
    if (emptyText) lines.push('Received: ""');
    if (showReceived) {
      const actual = name === 'toHaveAttribute' && received === null ? '' : received;
      if (pattern || substring) lines.push('Received string:' + (isNot ? ' ' : pattern ? '  ' : '    ') + printable(actual));
      else if (!isNot && name === 'toHaveAttribute' && received === null && expected === '')
        lines.push('Received: serializes to the same string');
      else lines.push('Received: ' + (state ? actual : printable(actual)));
    }
  }
  if (timedOut) lines.push('Timeout:' + pad + timeout + 'ms');
  if (showDiff) {
    const diff = observation.diff ?? (propertyDiff
      ? lineDiff(printable(expected, 2), printable(received, 2)) : lineDiff(expected, received));
    lines.push('- Expected  - ' + diff.del, '+ Received  + ' + diff.add, '');
    if (array) lines.push('  Array [');
    for (const {k, t} of diff.lines) lines.push((k === '=' ? ' ' : k) + (array ? '   ' + t + ',' : ' ' + t));
    if (array) lines.push('  ]');
  }
  if (missing) lines.push('Error: element(s) not found');
  if (reason) lines.push('Error: ' + reason.trimEnd());
  if (showReceived) {
    if (array || name === 'toHaveCount' || spec.expression.endsWith('.array'))
      log.push('locator resolved to ' + observation.count + ' element' + (observation.count === 1 ? '' : 's'));
    else if (locator && observation.preview) {
      const count = observation.repetitions ?? 1;
      log.push((count > 1 ? count + ' × ' : '') + 'locator resolved to ' + observation.preview);
    }
    if (received !== undefined) log.push('unexpected value "' + received + '"');
  }
  if (observation?.log) log.push(...observation.log);
  if (!observation && reason?.startsWith('The assertion was aborted:')) log.length = 0;
  if (log.length) lines.push('', 'Call log:', ...log.map(line => '  - ' + line));
  const message = lines.join('\n') + '\n';
  const error = new Error(message);
  const site = callsite?.();
  if (site) error.stack = error.toString() + '\n' + site;
  error.matcherResult = {name, expected, actual: received, message, pass: isNot, log,
    timeout: timedOut ? timeout : undefined, ariaSnapshot: observation?.ariaSnapshot};
  return error;
}

async function matchURL(page, predicate, spec, signal, failure) {
  const end = spec.timeout ? performance.now() + spec.timeout : Infinity;
  for (;;) {
    if (page._locatorHandlers?.size)
      await runLocatorHandlers(page, end, (log, reason) => failure({log, blocked:true}, reason, !reason), {signal});
    const href = await page.urlAsync();
    const matches = typeof predicate === 'function' ? predicate(new URL(href)) : predicate.test(href);
    // Predicate assertions use waitForURL's default load state. Keep polling
    // under the assertion's deadline even if the navigation itself stalls.
    if (Boolean(matches) !== spec.isNot && !signal?.aborted &&
        page._loadStates.has('load') && !page._pendingLoad) return;
    if (signal?.aborted || (spec.timeout && performance.now() >= end))
      throw failure({found:true, hasReceived:true, received:href}, signal?.aborted ? abortMessage(signal) : '', !signal?.aborted);
    const wait = spec.timeout ? Math.min(50, Math.max(1, end - performance.now())) : 50;
    if (page._driver?.pushEvents) await page._driver.waitEvent(wait).catch(() => {});
    else await sleep(wait);
  }
}

function abortMessage(signal) {
  return String(signal.reason?.message ?? signal.reason);
}

async function browserMatcher(actual, key, args, isNot, defaults, callsite) {
  if (typeof actual?._assert !== 'function') throw TypeError(key + ' requires a Page or Locator');
  const spec = {isNot, matcher: key, structured: true, page: typeof actual.mainFrame === 'function'};
  if (typeof actual.toString === 'function') {
    const label = actual.toString();
    if (label && label !== '[object Object]') spec.locator = label;
  }
  let [expected, options] = args;
  let baseline;
  if (key in states) {
    options = expected;
    const [normal, opposite] = states[key];
    spec.expression = 'to.be.' + (opposite && options?.[normal] === false ? opposite : normal);
    if (key === 'toBeChecked') {
      if (options?.indeterminate && options?.checked !== undefined)
        throw new Error("Can't assert indeterminate and checked at the same time");
      spec.expectedValue = {checked: options?.checked, indeterminate: options?.indeterminate};
    }
    if (key === 'toBeInViewport') spec.expectedNumber = options?.ratio ?? 0;
  } else {
    let name = values[key];
    if (['attribute', 'css', 'property'].includes(name)) {
      spec.expressionArg = expected;
      if (name !== 'attribute' || typeof options === 'string' || options instanceof RegExp) {
        expected = args[1];
        options = args[2];
        if (name === 'attribute') name += '.value';
      }
    }
    spec.expression = 'to.have.' + name;
    if (name === 'url' && typeof expected === 'string')
      expected = resolveURL(expected, actual._context?._baseURL);
    if (name === 'role' && typeof expected !== 'string')
      throw new Error('"role" argument in toHaveRole must be a string');
    if (name === 'aria') {
      if (typeof expected !== 'string') options = {...options, ...expected};
      ariaBaselineFn ??= lazyRequire('./snapshot-aria.js').ariaBaseline;
      baseline = ariaBaselineFn(getActiveTestContext()?.info, expected, isNot, callsite);
      if (!baseline) return;
      spec.expression = 'to.match.aria';
      spec.template = expected = baseline.withChildren(unindent(baseline.template));
    } else if (name === 'count') {
      if (!Number.isSafeInteger(expected)) throw TypeError('Expected an integer count');
      spec.expectedNumber = expected;
    } else if (name === 'property') {
      spec.propertyWire = serializeArgument(expected, actual._page);
    } else if (name === 'url' && (typeof expected === 'function' || (globalThis.URLPattern && expected instanceof URLPattern))) {
      spec.predicate = true;
    } else if (name === 'url' && typeof expected !== 'string' && !(expected instanceof RegExp)) {
      throw new TypeError('expect(page).toHaveURL(expected) failed\n\nError: expected value must be a string or regular expression\nExpected has type:  ' +
        typeof expected + '\nExpected has value: ' + util.inspect(expected) + '\n');
    } else if (name !== 'attribute') {
      const array = Array.isArray(expected);
      const contain = key.startsWith('toContain');
      if (contain && (name === 'class' || array)) spec.expression = 'to.contain.' + name;
      if (array && name !== 'values') spec.expression += '.array';
      spec.useInnerText = options?.useInnerText;
      spec.pseudo = options?.pseudo;
      const normalize = name === 'text' || name === 'title' || name.startsWith('accessible.');
      spec.expectedText = (array ? expected : [expected]).map(v => textMatcher(v, options, normalize, contain && name === 'text'));
    }
  }
  spec.callArg = callArgFor(key, options);
  // The reference project sets expect.timeout in tests/library/playwright.config.ts.
  const timeout = options?.timeout ?? defaults.timeout ?? getActiveTestContext()?.info?.project?.expect?.timeout ?? (process.env.BLOOD_UPSTREAM_REFERENCE ? 10000 : 5000);
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
  spec.timeout = timeout;
  spec.totalTimeout = timeout;

  const signal = options?.signal;
  let received;
  const failure = (obs, reason, timedOut) => {
    // Only a completed comparison can supply a new baseline.
    received = obs?.found && !obs.error && !reason && !signal?.aborted ? obs.received : undefined;
    return browserFailure(spec, expected, obs, reason, timedOut, callsite);
  };
  if (signal?.aborted) throw failure(null, 'The assertion was aborted: ' + abortMessage(signal));
  if (spec.predicate) return matchURL(actual, expected, spec, signal, failure);
  if (spec.page && key === 'toMatchAriaSnapshot') {
    actual = actual.locator('body');
    actual._unfiltered = true; // A page assertion ignores locateOnlyVisible.
  }
  // A test which times out reports what its pending assertions last saw.
  const info = getActiveTestContext()?.info;
  const state = {};
  const interrupted = () => failure(state.last, undefined, false);
  info?._pendingAssertions?.add(interrupted);
  try {
    await pollAssertion(actual, spec, signal, failure, state);
  } catch (error) {
    if (error.matcherResult) {
      if (typeof received?.regex === 'string' && baseline?.settle(received.regex)) return;
      throw error;
    }
    if (key === 'toMatchAriaSnapshot' && error.message.startsWith('expect: '))
      throw failure(null, error.message.slice(8).trimEnd());
    throw error;
  } finally { info?._pendingAssertions?.delete(interrupted); }
}

let nextAssertion = 0;
export async function pollAssertion(actual, spec, signal, failure, state = {}) {
  // Native observation slices belong to one public assertion, even outside
  // a test runner step. Keep concurrent assertions on one locator distinct.
  const ownerPage = actual._page ?? actual;
  if (ownerPage._context?.tracing?._recording)
    spec = {...spec, traceAssertion:++nextAssertion};
  const {timeout} = spec;
  const deadline = timeout === 0 ? Infinity : performance.now() + timeout;
  // Use Playwright's assertion retry schedule. No single delay should
  // consume more than a fifth of the assertion budget. Short timeouts
  // keep native observation slices to catch changes close to the deadline.
  const backoff = [0, 20, 50, 100, 100, 500].filter(ms => !timeout || ms <= timeout / 5);
  const singleProbe = backoff.at(-1) === 500;
  let attempt = 0, last;
  const observe = raw => {
    const obs = JSON.parse(raw);
    if (obs.preview && obs.preview === last?.preview) obs.repetitions = (last.repetitions ?? 1) + 1;
    state.last = obs;
    return obs;
  };
  for (;;) {
    if (signal?.aborted) {
      const detail = 'operation was aborted: ' + abortMessage(signal);
      throw failure({...last, log: [detail]}, last ? undefined : detail);
    }
    const owner = actual._page ?? actual;
    if (last && deadline <= performance.now()) throw failure(last, undefined, true);
    const retryInClient = failure && owner._locatorHandlers?.size &&
      await runLocatorHandlers(owner, deadline, (log, reason) => failure({log, blocked:true}, reason, !reason), {signal});
    const left = timeout ? Math.max(1, Math.ceil(deadline - performance.now())) : 0;
    const final = timeout && (left <= 80 || timeout <= 100);
    const slice = {...spec, timeout: left, totalTimeout: timeout};
    const watch = !final && singleProbe && !signal && attempt < 2 &&
      !owner._locatorHandlers?.size && spec.expression === 'to.have.text' && !spec.isNot;
    if (watch) slice.sliceMs = backoff[attempt + 1];
    else if (retryInClient || (!final && singleProbe)) slice.retryInClient = true;
    else if (!final) slice.sliceMs = 80;
    try {
      await actual._assert(slice);
      if (signal?.aborted) continue;
      return;
    } catch (error) {
      const message = error.message.replace(/^expect: /, '');
      const failed = '__blood_expect_failed__:';
      if (failure && message.startsWith(failed)) {
        const obs = observe(message.slice(failed.length));
        if (signal?.aborted && !obs.error) {
          last = obs;
          continue;
        }
        throw failure(obs, obs.error, !obs.error);
      }
      if (!message.startsWith(RETRY_PREFIX)) {
        const page = actual._page ?? actual;
        if (failure && page.isClosed?.()) throw failure(last, page._closeReason ?? error.message);
        throw error;
      }
      if (failure && message.length > RETRY_PREFIX.length) last = observe(message.slice(RETRY_PREFIX.length));
      const delay = backoff[Math.min(attempt++, backoff.length - 1)];
      if (watch) continue;
      if (!signal?.aborted && delay) await sleep(Math.min(delay, Math.max(1, deadline - performance.now())));
    }
  }
}

const asymmetric = Symbol('asymmetric');
const enumerableSymbols = obj => Object.getOwnPropertySymbols(obj).filter(s => Object.propertyIsEnumerable.call(obj, s));
const ownEnumerableKeys = obj => [...Object.keys(obj), ...enumerableSymbols(obj)];
const isPlainObject = obj => {
  if (!obj || typeof obj !== 'object') return false;
  const proto = Object.getPrototypeOf(obj);
  return proto === Object.prototype || proto === null;
};

function compareBuffers(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const va = new Uint8Array(a.buffer ?? a, a.byteOffset ?? 0, a.byteLength);
  const vb = new Uint8Array(b.buffer ?? b, b.byteOffset ?? 0, b.byteLength);
  for (let i = 0; i < va.length; i++) {
    if (va[i] !== vb[i]) return false;
  }
  return true;
}

function deepEqual(actual, expected, strict = false, partial = false, seenA = new Map(), seenB = new Map()) {
  if (!strict && expected?.[asymmetric]) return expected[asymmetric](actual);
  if (Object.is(actual, expected)) return true;
  if (!actual || !expected || typeof actual !== 'object' || typeof expected !== 'object') return false;

  // Pair active ancestors to compare cycles. A shared sibling reference
  // has the same value as two equal copies of the object.
  if (seenA.has(actual) || seenB.has(expected)) {
    return seenA.get(actual) === expected && seenB.get(expected) === actual;
  }
  seenA.set(actual, expected);
  seenB.set(expected, actual);
  try { return comparePair(actual, expected, strict, partial, seenA, seenB); }
  finally {
    seenA.delete(actual);
    seenB.delete(expected);
  }
}

function comparePair(actual, expected, strict, partial, seenA, seenB) {
  if (actual instanceof Date && expected instanceof Date) {
    return (!strict || Object.getPrototypeOf(actual) === Object.getPrototypeOf(expected)) &&
      Object.is(actual.getTime(), expected.getTime());
  }
  if (actual instanceof RegExp && expected instanceof RegExp) {
    return (!strict || Object.getPrototypeOf(actual) === Object.getPrototypeOf(expected)) &&
      actual.source === expected.source && actual.flags === expected.flags;
  }
  if (actual instanceof ArrayBuffer && expected instanceof ArrayBuffer) {
    return compareBuffers(actual, expected);
  }
  if (ArrayBuffer.isView(actual) && ArrayBuffer.isView(expected)) {
    return Object.getPrototypeOf(actual) === Object.getPrototypeOf(expected) &&
      compareBuffers(actual, expected);
  }
  if (actual instanceof Set && expected instanceof Set) {
    if (actual.size !== expected.size) return false;
    if (strict && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
    const unmatched = [...actual];
    for (const item of expected) {
      const idx = unmatched.findIndex(cand => deepEqual(cand, item, strict, partial, seenA, seenB));
      if (idx < 0) return false;
      unmatched.splice(idx, 1);
    }
    return true;
  }
  if (actual instanceof Map && expected instanceof Map) {
    if (actual.size !== expected.size) return false;
    if (strict && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
    const unmatched = [...actual.entries()];
    for (const [ek, ev] of expected.entries()) {
      const idx = unmatched.findIndex(([ak, av]) =>
        deepEqual(ak, ek, strict, partial, seenA, seenB) &&
        deepEqual(av, ev, strict, partial, seenA, seenB)
      );
      if (idx < 0) return false;
      unmatched.splice(idx, 1);
    }
    return true;
  }
  if (actual instanceof Error && expected instanceof Error) {
    if (strict && Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
    return actual.name === expected.name && actual.message === expected.message;
  }

  const expectedIsArray = Array.isArray(expected);
  const actualIsArray = Array.isArray(actual);
  if (expectedIsArray !== actualIsArray) return false;

  if (strict) {
    if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
  } else if (!partial) {
    if (expectedIsArray) {
      // arrays match regardless of subclass check below
    } else if (!isPlainObject(expected) && !isPlainObject(actual)) {
      if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
    } else if (!isPlainObject(expected) || !isPlainObject(actual)) {
      return false;
    }
  } else {
    if (!(expectedIsArray || isPlainObject(expected))) return false;
  }

  if (expectedIsArray) {
    if (actual.length !== expected.length) return false;
    for (let i = 0; i < expected.length; i++) {
      if (strict && (Object.hasOwn(actual, i) !== Object.hasOwn(expected, i))) return false;
      if (!deepEqual(actual[i], expected[i], strict, partial, seenA, seenB)) return false;
    }
    const aSyms = enumerableSymbols(actual);
    const eSyms = enumerableSymbols(expected);
    if (!partial && aSyms.length !== eSyms.length) return false;
    for (const s of eSyms) {
      if (!Object.hasOwn(actual, s)) return false;
      if (!deepEqual(actual[s], expected[s], strict, partial, seenA, seenB)) return false;
    }
    return true;
  }

  const filterKeys = obj => {
    const keys = ownEnumerableKeys(obj);
    return strict || partial ? keys : keys.filter(k => obj[k] !== undefined);
  };
  const eKeys = filterKeys(expected);
  const own = (obj, k) => Object.hasOwn(obj, k) ? obj[k] : undefined;
  // A missing property equals an undefined one, also for asymmetric matchers.
  if (!partial && !strict) return [...new Set([...eKeys, ...filterKeys(actual)])]
    .every(k => deepEqual(own(actual, k), own(expected, k), strict, partial, seenA, seenB));
  if (!partial && eKeys.length !== filterKeys(actual).length) return false;
  return eKeys.every(k => Object.hasOwn(actual, k) && deepEqual(actual[k], expected[k], strict, partial, seenA, seenB));
}

export const matches = (actual, expected, partial = false) => deepEqual(actual, expected, false, partial);
const regexpMatches = (a, re) => new RegExp(re.source, re.flags).test(a);

function errorMatches(error, expected) {
  if (expected === undefined) return true;
  if (typeof expected === 'function') return error instanceof expected;
  const message = String(error?.message ?? error);
  if (expected instanceof RegExp) return regexpMatches(message, expected);
  if (typeof expected === 'string') return message.includes(expected);
  return expected instanceof Error ? message === expected.message : matches(error, expected, true);
}

function isTextContentType(contentType) {
  if (!contentType) return false;
  const lower = String(contentType).toLowerCase();
  if (lower.startsWith('text/')) return true;
  if (lower.includes('charset=')) return true;
  return /application\/(?:[\w.+-]*\+)?(?:json|xml|javascript|x-www-form-urlencoded)/.test(lower);
}

function isAPIResponseLike(value) {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof value.ok === 'function' &&
    typeof value.status === 'function' &&
    typeof value.statusText === 'function' &&
    typeof value.url === 'function' &&
    typeof value.headers === 'function' &&
    typeof value.text === 'function'
  );
}

async function verifyOK(value, isNot, message) {
  if (!isAPIResponseLike(value))
    throw new Error('toBeOK can be only used with APIResponse object');
  const ok = Boolean(value.ok());
  if (ok !== isNot) return;
  const lines = [
    message || `expect(response).${isNot ? 'not.' : ''}toBeOK() failed`,
    `→ ${value.request?.()?.method?.() || 'GET'} ${value.url()}`,
    `← ${value.status()} ${value.statusText()}`,
  ];
  if (!isNot) {
    const contentType = value.headers()?.['content-type'] || value.headers()?.['Content-Type'];
    if (isTextContentType(contentType)) {
      const text = await value.text().catch(() => '');
      if (text) lines.push(`Response text:\n${text}`);
    }
  }
  const error = new assert.AssertionError({
    actual: value.status(),
    expected: isNot ? 'not 2xx' : '2xx',
    operator: (isNot ? 'not.' : '') + 'toBeOK',
    message: lines.join('\n'),
  });
  error.matcherResult = {name: 'toBeOK', pass: ok, actual: value.status(), expected: isNot ? 'not 2xx' : '2xx', message: () => error.message};
  throw error;
}

// A comparison would coerce null to 0, so a missing measurement could pass.
function numeric(received, expected, types = ['number', 'bigint']) {
  for (const [name, value] of Object.entries({received, expected}))
    if (!types.includes(typeof value))
      throw TypeError('Matcher error: ' + name + ' value must be a ' + types.join(' or ') + '\n\n' +
        (name === 'received' ? 'Received' : 'Expected') + ' has value: ' + display(value));
  return true;
}

const predicates = {
  toBe: Object.is,
  toEqual: (a, b) => matches(a, b),
  toStrictEqual: (a, b) => deepEqual(a, b, true, false),
  toMatchObject: (a, b) => {
    if (!a || typeof a !== 'object') throw TypeError('Matcher value must be a non-null object');
    if (!b || typeof b !== 'object') throw TypeError('Expected value must be a non-null object');
    return matches(a, b, true);
  },
  toBeTruthy: a => !!a, toBeFalsy: a => !a, toBeDefined: a => a !== undefined,
  toBeUndefined: a => a === undefined, toBeNull: a => a === null, toBeNaN: Number.isNaN,
  toHaveLength: (a, b) => {
    if (a == null || typeof a.length !== 'number') throw TypeError('Value must have a numeric length property');
    return a.length === b;
  },
  toBeInstanceOf: (a, b) => a instanceof b,
  toBeGreaterThan: (a, b) => numeric(a, b) && a > b, toBeGreaterThanOrEqual: (a, b) => numeric(a, b) && a >= b,
  toBeLessThan: (a, b) => numeric(a, b) && a < b, toBeLessThanOrEqual: (a, b) => numeric(a, b) && a <= b,
  toBeCloseTo: (a, b, n = 2) => numeric(a, b, ['number']) && (a === b || Math.abs(a - b) < 0.5 * 10 ** -n),
  toMatch: (a, b) => {
    if (typeof a !== 'string') throw TypeError('Matcher value must be a string');
    if (typeof b !== 'string' && !(b instanceof RegExp)) throw TypeError('Expected value must be a string or regular expression');
    return typeof b === 'string' ? a.includes(b) : regexpMatches(a, b);
  },
  toContain: (a, b) => typeof a === 'string' ? a.includes(b) : (a != null && typeof a[Symbol.iterator] === 'function' ? Array.from(a).includes(b) : false),
  toContainEqual: (a, b) => a != null && typeof a[Symbol.iterator] === 'function' ? Array.from(a).some(v => matches(v, b)) : false,
  toHaveProperty(a, path, ...v) {
    if (a == null) return false;
    for (const k of Array.isArray(path) ? path : path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
      if (a == null || !(k in Object(a))) return false;
      a = a[k];
    }
    return !v.length || matches(a, v[0]);
  },
};

const INCOMPATIBLE = 'It looks like you are using custom expect matchers that are not compatible with Playwright. ' +
  'See https://aka.ms/playwright/expect-compatibility';

// The `this` of a custom matcher.
function matcherContext(isNot, promise, timeout) {
  const printExpected = value => display(value);
  const printReceived = value => display(value);
  const matcherHint = (name, received = 'received', expected = 'expected', options = {}) =>
    'expect(' + received + ')' + (options.promise ? '.' + options.promise : '') + (options.isNot ? '.not' : '') +
    '.' + name + '(' + expected + ')';
  return {isNot, promise: promise ?? '', timeout,
    utils: {matcherHint, printExpected, printReceived, stringify: value => display(value)},
    equals() { throw Error(INCOMPATIBLE); }};
}

// Jest's layout of a value, for line diffs of failed equality checks.
function pretty(value, indent = '', parents = new Set()) {
  if (value?.[asymmetric]) return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (!value || typeof value !== 'object' || util.types.isProxy(value)) return display(value);
  const array = Array.isArray(value);
  const proto = Object.getPrototypeOf(value);
  if (!array && proto !== Object.prototype && proto !== null) return display(value);
  if (parents.has(value) || parents.size > 8) return '[Circular]';
  parents.add(value);
  const inner = indent + '  ';
  const lines = Object.keys(value).slice(0, 200).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const item = descriptor.get || descriptor.set ? '[Accessor]' : pretty(descriptor.value, inner, parents);
    return inner + (array ? '' : JSON.stringify(key) + ': ') + item + ',';
  });
  parents.delete(value);
  const [open, close] = array ? ['Array [', ']'] : ['Object {', '}'];
  return lines.length ? [open, ...lines, indent + close].join('\n') : open + close;
}

// Shown in place of `Expected:`/`Received:` when two structures differ.
function structureDiff(expected, actual) {
  const structure = value => value !== null && typeof value === 'object' && !value[asymmetric] &&
    (Array.isArray(value) || isPlainObject(value));
  if (!structure(expected) || !structure(actual)) return;
  const diff = lineDiff(pretty(expected), pretty(actual));
  return ['- Expected  - ' + diff.del, '+ Received  + ' + diff.add, '',
    ...diff.lines.map(({k, t}) => (k === '=' ? '  ' : k + ' ') + t)].join('\n');
}

// Format only plain structures ourselves. Do not invoke user getters,
// toJSON, or custom inspection hooks while describing a failed assertion.
function display(value, parents = new Set(), budget = {remaining:300}) {
  if (value?.[asymmetric] && !util.types.isProxy(value)) return String(value);
  const fallback = () => util.inspect(value, {depth:4, customInspect:false, maxArrayLength:50});
  if (--budget.remaining < 0) return '…';
  if (util.types.isProxy(value)) return fallback();
  if (typeof value === 'string') return value.length > 10000 ? fallback() : JSON.stringify(value);
  if (typeof value === 'function') {
    const name = Object.getOwnPropertyDescriptor(value, 'name')?.value;
    return '[Function ' + (typeof name === 'string' && name || 'anonymous') + ']';
  }
  if (value === null || typeof value !== 'object') return fallback();
  const array = Array.isArray(value);
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    return fallback();
  if (parents.has(value)) return '[Circular]';
  if (parents.size > 4) return array ? '[Array]' : '[Object]';
  const keys = Object.keys(value);
  if (keys.length > 50 || Object.getOwnPropertySymbols(value).length || array && keys.length !== value.length) return fallback();
  parents.add(value);
  const parts = keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const item = descriptor.get || descriptor.set ? '[Accessor]' : display(descriptor.value, parents, budget);
    return array ? item : JSON.stringify(key) + ': ' + item;
  });
  parents.delete(value);
  return array ? '[' + parts.join(', ') + ']' : '{' + parts.join(', ') + '}';
}

// The step context adds frames of its own between a matcher and its caller.
const innerFrames = [import.meta.url, new URL('./test.js', import.meta.url).href, 'node:'];
// Formatting a stack takes longer than most assertions compute, so leave that to a failure.
function callerFrame() {
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 30;
    const caller = new Error();
    return () => String(caller.stack).split('\n').find(line => line.trim().startsWith('at ') && !innerFrames.some(part => line.includes(part)));
  } finally { Error.stackTraceLimit = limit; }
}

// A promise which settled the wrong way fails before the matcher runs.
function promiseFailure(promise, isNot, key, problem, value) {
  const header = 'expect(received).' + promise + (isNot ? '.not' : '') + '.' + key + '()';
  const [reason, label] = problem === 'none' ?
    ['Matcher error: received value must be a promise or a function returning a promise', ''] :
    promise === 'rejects' ? ['Received promise resolved instead of rejected', 'Resolved to value: '] :
      ['Received promise rejected instead of resolved', 'Rejected to value: '];
  const shown = value instanceof Error ? '[' + value.name + ': ' + value.message + ']' : display(value);
  const error = new Error(header + '\n\n' + reason + (label && '\n' + label + shown));
  error.matcherResult = {name: key, pass: isNot, message: () => error.message};
  return error;
}

function verify(pass, key, actual, expected, isNot, message) {
  if (Boolean(pass) !== isNot) return;
  const operator = (isNot ? 'not.' : '') + key;
  const bare = ['toBeTruthy','toBeFalsy','toBeDefined','toBeUndefined','toBeNull','toBeNaN'].includes(key);
  const title = 'expect(received).' + operator + (bare ? '()' : '(expected)') +
    (key === 'toBe' ? ' // Object.is equality' : key === 'toEqual' ? ' // deep equality' : '');
  const deep = ['toEqual', 'toStrictEqual'].includes(key);
  const detail = title + '\n\n' + (!isNot && deep && structureDiff(expected, actual) ||
    (bare ? '' : 'Expected: ' + (isNot ? 'not ' : '') + display(expected) + '\n') + 'Received: ' + display(actual));
  const error = new assert.AssertionError({actual, expected, operator, message: message ? message + '\n\n' + detail : detail});
  error.matcherResult = {name: key, pass: Boolean(pass), actual, expected, message: () => error.message};
  throw error;
}

// A rejected predicate terminates expect.poll. Only matcher failures are
// retried. For toPass the callback itself is the matcher.
async function poll(probe, {intervals = [100, 250, 500, 1000], timeout}, origin) {
  const state = softErrors.getStore();
  if (state?.closed) return;
  const info = state?.info;
  const signal = state && (state.controller ??= new AbortController()).signal;
  const start = performance.now();
  const matcherDeadline = timeout ? start + timeout : Infinity;
  // Reserve time to report the last observation before the native test deadline.
  const testDeadline = info?.timeout ? (info._startedMono ?? start) + info.timeout - 250 : Infinity;
  const deadline = Math.min(matcherDeadline, testDeadline);
  const stopped = Symbol('stopped');
  let last;
  for (let attempt = 0; !signal?.aborted && performance.now() < deadline; ++attempt) {
    let timer, stop, result;
    // Each probe owns its timer and abort listener, including unbounded polls.
    const boundary = new Promise(resolve => {
      stop = () => resolve(stopped);
      if (Number.isFinite(deadline)) timer = setTimeout(stop, Math.max(0, deadline - performance.now()));
      signal?.addEventListener('abort', stop, {once:true});
    });
    try {
      result = await Promise.race([probe(), boundary]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
    if (result === stopped) break;
    if (!result) return;
    last = result.error;
    const delay = intervals[Math.min(attempt, intervals.length - 1)] ?? 1000;
    if (performance.now() + delay >= deadline) break;
    try { await sleep(delay, undefined, {signal}); }
    catch (error) { if (signal?.aborted) return; throw error; }
  }
  if (signal?.aborted) return;
  const reason = testDeadline < matcherDeadline ? 'Test timeout of ' + info.timeout + 'ms exceeded' :
    'Timeout ' + timeout + 'ms exceeded while waiting on the predicate';
  const error = new Error(last !== undefined ? (last?.message ?? String(last)) + '\n\nCall Log:\n- ' + reason : reason);
  if (last?.matcherResult) error.matcherResult = last.matcherResult;
  error.stack = error.toString() + '\n' + origin.stack.split('\n').slice(1).join('\n');
  throw error;
}

// These describe one capture. Upstream ignores them in the project config.
const callOnlyScreenshotOptions = new Set(['clip', 'fullPage', 'mask', 'maskColor', 'omitBackground', 'signal', 'type']);
const screenshotDefaults = options => options &&
  Object.fromEntries(Object.entries(options).filter(([key]) => !callOnlyScreenshotOptions.has(key)));

function stepTitle(key, [name], opts, isNot, message) {
  if (key === 'toHaveScreenshot') {
    if (name && typeof name === 'object' && !Array.isArray(name)) name = name.name;
    if (Array.isArray(name)) name = name.join(sep);
    if (name) key += '(' + name + ')';
  }
  if (message) return message;
  return 'Expect "' + (opts.poll ? 'poll ' : '') + (opts.soft ? 'soft ' : '') + (isNot ? 'not ' : '') + key + '"';
}

const isBuiltin = name => [states, values, predicates].some(set => Object.hasOwn(set, name)) ||
  ['toBeOK', 'toPass', 'toHaveScreenshot', 'toMatchSnapshot', 'toThrow', 'toThrowError'].includes(name);

const matcherSets = new WeakMap();

// Combine custom matchers without mutating the source assertions or leaking
// their timeout and soft-assertion preferences to unrelated tests.
export function mergeExpects(...assertions) {
  const matchers = assertions.map(assertion => matcherSets.get(assertion) ?? {});
  return createExpect({}, Object.assign(Object.create(null), ...matchers));
}

function createExpect(defaults = {}, custom = {}, root = false) {
  const messageOf = msg => (typeof msg === 'string' ? msg : msg?.message) ?? defaults.message;
  const assertion = (actual, msg, opts) =>
    chain(actual, messageOf(msg), opts, typeof actual === 'function' ? new Error() : undefined);
  const api = (actual, msg) => assertion(actual, msg, defaults);
  const soft = (actual, msg) => assertion(actual, msg, {...defaults, soft:true});
  const pollOf = soft => (actual, options) => {
    if (typeof actual !== 'function')
      throw new Error('`expect.poll()` accepts only function as a first argument');
    const opts = typeof options === 'string' ? {message:options} : options;
    return assertion(actual, opts, {...defaults, ...opts, soft, poll:true});
  };
  soft.poll = pollOf(true);
  function chain(actual, message, opts, origin) {
    const isNot = Boolean(opts.isNot);
    const fail = err => {
      // A new baseline fails the test but does not interrupt it.
      const soft = opts.soft || err?._soft;
      if (message && err instanceof Error && !err.message.startsWith(message)) {
        const original = err;
        err = new Error(message + '\n\n' + original.message);
        if (original.matcherResult) err.matcherResult = original.matcherResult;
        if (original.stack) err.stack = err.toString() + original.stack.slice(original.toString().length);
      }
      formatErrorStack(err);
      const bucket = soft && softErrors.getStore();
      if (!bucket) throw err;
      const steps = getActiveTestContext()?.steps;
      if (steps?.length && bucket.info?._steps && Object.isExtensible(err))
        Object.defineProperty(err, '_stepPath', {value:steps, configurable:true});
      bucket.errors.push(err);
      if (bucket.info?.errors) {
        bucket.info.errors.push(err);
        bucket.info.error ??= err;
      }
    };
    function run(value, key, args) {
      if (Object.hasOwn(custom, key)) {
        const timeout = opts.timeout ?? getActiveTestContext()?.info?.project?.expect?.timeout ?? 5000;
        const result = custom[key].call(matcherContext(isNot, opts.promise, timeout), value, ...args);
        const verifyCustom = r => {
          if (Boolean(r.pass) !== isNot) return;
          verify(r.pass, key, value, args[0], isNot, r.message?.());
        };
        return result?.then ? result.then(verifyCustom) : verifyCustom(result);
      }
      if (Object.hasOwn(states, key) || Object.hasOwn(values, key)) {
        if (key === 'toContainClass') {
          if (args[0] instanceof RegExp) throw TypeError('"expected" argument in toContainClass cannot be a RegExp value');
          if (Array.isArray(args[0]) && args[0].some(v => v instanceof RegExp))
            throw TypeError('"expected" argument in toContainClass cannot contain RegExp values');
        }
        return browserMatcher(value, key, args, isNot, opts, callerFrame());
      }
      if (key === 'toHaveScreenshot') {
        if (args.length === 1 && args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
          const {name, ...options} = args[0];
          args = [name, options];
        }
        if (args.length > 2) throw TypeError('Expected a screenshot filename and optional options');
        const project = getActiveTestContext()?.info?.project;
        const defaults = screenshotDefaults(project?.expect?.toHaveScreenshot);
        const frame = callerFrame();
        const timeout = args[1]?.timeout ?? opts.timeout ?? defaults?.timeout ?? project?.expect?.timeout ?? (process.env.BLOOD_UPSTREAM_REFERENCE ? 10000 : 5000);
        return import('./expect-screenshot.js').then(({matchScreenshot}) => matchScreenshot(value, args[0], isNot, defaults ? {...defaults, ...args[1]} : args[1], timeout))
          .catch(error => {
            // Report the assertion instead of the client's own frames.
            if (error?.matcherResult && frame()) error.stack = error.toString() + '\n' + frame();
            throw error;
          });
      }
      if (key === 'toPass') {
        if (typeof value !== 'function') throw TypeError('Expected a function');
        const options = {timeout: 0, ...getActiveTestContext()?.info?.project?.expect?.toPass, ...args[0]};
        return poll(async () => {
          try { await value(); }
          catch (error) { return isNot ? undefined : {error}; }
          return isNot ? {} : undefined;
        }, options, origin);
      }
      if (key === 'toMatchSnapshot') {
        if (args.length > 2) throw TypeError('Expected a snapshot name and optional comparison options');
        matchSnapshotFn ??= lazyRequire('./snapshot-files.js').matchSnapshot;
        return matchSnapshotFn(value, args[0], isNot, message, args[1]);
      }
      if (key === 'toBeOK') return verifyOK(value, isNot, message);
      if (key === 'toThrow' || key === 'toThrowError') {
        if (opts.promise === 'rejects') return verify(errorMatches(value, args[0]), key, value, args[0], isNot, message);
        if (typeof value !== 'function') throw TypeError('Expected a function');
        let thrown = false, error;
        try { value(); } catch (e) { thrown = true; error = e; }
        return verify(thrown && errorMatches(error, args[0]), key, error, args[0], isNot, message);
      }
      if (!Object.hasOwn(predicates, key)) throw TypeError('Unsupported matcher ' + key);
      return verify(predicates[key](value, ...args), key, value, args[0], isNot, message);
    }
    return new Proxy({}, {get(_, key) {
      if (key === 'then' || typeof key === 'symbol') return undefined;
      if (key === 'not') return chain(actual, message, {...opts, isNot: !isNot}, origin);
      if (key === 'resolves' || key === 'rejects') return chain(actual, message, {...opts, promise: key}, origin);
      return (...args) => {
        const ctx = getActiveTestContext();
        // Debug only the matcher name. Arguments and custom messages may contain secrets.
        if (process.env.DEBUG?.split(/[,\s]+/).includes('pw:api'))
          console.error('pw:api => Expect ' + JSON.stringify(key) + ' started');
        const locator = ctx?.info?._reportStep && actual?._page?._apiStep && typeof actual._selector === 'string' ? String(actual) : '';
        const step = ctx?.info?._reportStep?.('expect', stepTitle(key, args, opts, isNot, message), ctx.activeStep);
        if (locator && step?.record) Object.assign(step.record, {subtitle:locator, params:{locator}});
        else if (step?.record?.stepId && args[0]) step.record.params = reportedParams({expected:args[0]});
        // Attachments, API calls and assertions made while this one runs
        // belong to its step.
        const within = callback => step?.record ?
          runWithTestContext({...ctx, activeStep:step.record}, callback) : callback();
        const invoke = (value, ...rest) => within(() => run(value, ...rest));
        // A boxed test.step reports its caller for assertions inside it.
        const end = error => {
          if (ctx?.boxedStack) ctx.info._boxError?.(error, ctx.boxedStack);
          step?.end(error);
        };
        // Each probe of expect.poll is an assertion of its own.
        const probeStep = async value => {
          const child = step?.record && ctx.info._reportStep('expect',
            'Expect "' + (isNot ? 'not ' : '') + key + '"', step.record,
            ctx.info._userLocation?.(origin?.stack) ?? null);
          try { await run(value, key, args); child?.end(); }
          catch (error) { child?.end(error); return {error}; }
        };
        try {
          let result;
          if (opts.poll) {
            if (opts.promise || Object.hasOwn(states, key) || Object.hasOwn(values, key) ||
                ['toBeOK', 'toPass', 'toHaveScreenshot', 'toMatchSnapshot'].includes(key))
              throw Error('`expect.poll()` does not support "' + (opts.promise ?? key) + '" matcher.');
            const timeout = opts.timeout ?? getActiveTestContext()?.info?.project?.expect?.timeout ?? 5000;
            result = within(() => poll(async () => {
              return probeStep(await actual());
            }, {timeout, intervals:opts.intervals}, origin));
          } else if (opts.promise) {
            const promise = typeof actual === 'function' ? actual() : actual;
            if (!promise?.then) throw promiseFailure(opts.promise, isNot, key, 'none');
            const wrong = value => { throw promiseFailure(opts.promise, isNot, key, 'settled', value); };
            result = Promise.resolve(promise).then(
              value => opts.promise === 'rejects' ? wrong(value) : invoke(value, key, args),
              error => opts.promise === 'resolves' ? wrong(error) : invoke(error, key, args),
            );
          } else result = invoke(actual, key, args);
          if (result?.then) return result.then(value => { step?.end(); return value; },
            error => { end(error); return fail(error); });
          step?.end();
          return result;
        } catch (e) { end(e); return fail(e); }
      };
    }});
  }
  matcherSets.set(api, custom);
  // Every custom matcher also works inside an equality check.
  const asymmetricMatcher = (name, inverted) => (...args) => ({
    [asymmetric]: actual => Boolean(custom[name].call(matcherContext(inverted, '', 5000), actual, ...args).pass) !== inverted,
    toString: () => (inverted ? 'not.' : '') + name + '<' + args.map(arg => display(arg)).join(', ') + '>',
  });
  const resolveTimeout = opts => opts.timeout ?? getActiveTestContext()?.info?.project?.expect?.timeout ?? 5000;
  const result = Object.assign(api, {
    soft,
    poll: pollOf(defaults.soft),
    configure: opts => createExpect({...defaults, ...opts}, custom),
    getState: () => matcherContext(Boolean(defaults.isNot), '', resolveTimeout(defaults)),
    // As in Playwright, extend() on the root expect also registers there, for
    // callers which ignore the result. Derived expects stay isolated, and
    // overrides of built-in matchers apply only to the returned expect.
    extend: extra => {
      for (const name of Object.keys(extra)) {
        if (!root || isBuiltin(name)) continue;
        custom[name] = extra[name];
        register(name);
      }
      return createExpect(defaults, {...custom, ...extra});
    },
    any: Ctor => {
      if (typeof Ctor !== 'function')
        throw new Error('any() expects to be passed a constructor function. Please pass one or use anything() to match any object.');
      return {[asymmetric]: v => v instanceof Ctor || (v != null && v.constructor === Ctor),
        toString: () => 'Any<' + Ctor.name + '>'};
    },
    anything: () => ({[asymmetric]: v => v != null}),
    objectContaining: obj => {
      if (typeof obj !== 'object' || obj === null)
        throw new Error("You must provide an object to ObjectContaining, not '" + (obj === null ? 'null' : typeof obj) + "'.");
      return {[asymmetric]: v => v != null && typeof v === 'object' && matches(v, obj, true)};
    },
    arrayContaining: arr => ({[asymmetric]: v => Array.isArray(v) && arr.every(item => v.some(x => matches(x, item)))}),
    arrayOf: item => ({[asymmetric]: v => Array.isArray(v) && v.every(x =>
      typeof item === 'function' ? api.any(item)[asymmetric](x) : matches(x, item)),
      toString: () => 'ArrayOf ' + (typeof item === 'function' ? String(api.any(item)) : pretty(item))}),
    stringContaining: s => ({[asymmetric]: v => typeof v === 'string' && v.includes(s)}),
    stringMatching: re => ({[asymmetric]: v => typeof v === 'string' && new RegExp(re).test(v)}),
    closeTo: (v, n) => {
      if (typeof v !== 'number') throw new Error('Expected is not a Number');
      return {[asymmetric]: actual => typeof actual === 'number' && predicates.toBeCloseTo(actual, v, n)};
    },
    not: {
      arrayOf: item => {
        const inner = api.arrayOf(item);
        return {[asymmetric]: v => !inner[asymmetric](v), toString: () => 'Not' + inner};
      },
      objectContaining: obj => {
        if (typeof obj !== 'object' || obj === null)
          throw new Error("You must provide an object to ObjectContaining, not '" + (obj === null ? 'null' : typeof obj) + "'.");
        return {[asymmetric]: v => !(v != null && typeof v === 'object' && matches(v, obj, true))};
      },
      arrayContaining: arr => ({[asymmetric]: v => !(Array.isArray(v) && arr.every(item => v.some(x => matches(x, item))))}),
      stringContaining: s => ({[asymmetric]: v => typeof v !== 'string' || !v.includes(s)}),
      stringMatching: re => ({[asymmetric]: v => typeof v !== 'string' || !new RegExp(re).test(v)}),
    },
  });
  function register(name) {
    // Built-in helpers such as any() keep their names.
    if (!Object.hasOwn(result, name)) result[name] = asymmetricMatcher(name, false);
    if (!Object.hasOwn(result.not, name)) result.not[name] = asymmetricMatcher(name, true);
  }
  Object.keys(custom).forEach(register);
  return result;
}
export const expect = createExpect({}, {}, true);
