import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as util from 'node:util';
import { serializeArgument } from './handles.js';
import { setTimeout as sleep } from 'node:timers/promises';

const softErrors = new AsyncLocalStorage();
const RETRY_PREFIX = '__blood_expect_retry__:';

export async function withSoftAssertions(callback) {
  const errors = [];
  let result;
  try { result = await softErrors.run(errors, callback); }
  catch (error) {
    if (!errors.length) throw error;
    errors.push(error);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.length + ' soft assertion failures');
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
    else if (locator && observation.preview) log.push('locator resolved to ' + observation.preview);
    if (received !== undefined) log.push('unexpected value "' + received + '"');
  }
  if (observation?.log) log.push(...observation.log);
  if (!observation && reason?.startsWith('The assertion was aborted:')) log.length = 0;
  if (log.length) lines.push('', 'Call log:', ...log.map(line => '  - ' + line));
  const message = lines.join('\n') + '\n';
  const error = new Error(message);
  if (callsite) error.stack = error.toString() + '\n' + callsite;
  error.matcherResult = {name, expected, actual: received, message, pass: isNot, log,
    timeout: timedOut ? timeout : undefined, ariaSnapshot: observation?.ariaSnapshot};
  return error;
}

async function matchURL(page, predicate, spec, signal, callsite) {
  const end = performance.now() + spec.timeout;
  for (;;) {
    const href = await page.urlAsync();
    const matches = typeof predicate === 'function' ? predicate(new URL(href)) : predicate.test(href);
    if (Boolean(matches) !== spec.isNot && !signal?.aborted) return;
    if (signal?.aborted || (spec.timeout && performance.now() >= end))
      throw browserFailure(spec, predicate, {found:true, hasReceived:true, received:href}, signal?.aborted ? abortMessage(signal) : '', !signal?.aborted, callsite);
    await sleep(spec.timeout ? Math.min(50, Math.max(1, end - performance.now())) : 50);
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
    if (name === 'role' && typeof expected !== 'string')
      throw new Error('"role" argument in toHaveRole must be a string');
    if (name === 'aria') {
      if (typeof expected !== 'string') throw TypeError('Expected an ARIA template string');
      spec.expression = 'to.match.aria';
      spec.template = expected = unindent(expected);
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
  const timeout = options?.timeout ?? defaults.timeout ?? (process.env.BLOOD_UPSTREAM_REFERENCE ? 10000 : 5000);
  if (!Number.isSafeInteger(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
  spec.timeout = timeout;
  spec.totalTimeout = timeout;

  const signal = options?.signal;
  const failure = (obs, reason, timedOut) => browserFailure(spec, expected, obs, reason, timedOut, callsite);
  if (signal?.aborted) throw failure(null, 'The assertion was aborted: ' + abortMessage(signal));
  if (spec.predicate) return matchURL(actual, expected, spec, signal, callsite);
  if (spec.page && key === 'toMatchAriaSnapshot') actual = actual.locator('body');
  try {
    await pollAssertion(actual, spec, signal, failure);
  } catch (error) {
    if (error.matcherResult) throw error;
    if (key === 'toMatchAriaSnapshot' && error.message.startsWith('expect: '))
      throw failure(null, error.message.slice(8).trimEnd());
    throw error;
  }
}

// Do not re-enter a page handler if the handler itself makes an assertion.
async function checkHandlers(page, deadline, signal, failure) {
  if (page._checkingHandlers) return;
  page._checkingHandlers = true;
  try {
    for (const [locator, entry] of page._locatorHandlers) {
      if (!await locator.isVisible()) continue;
      if (--entry.times === 0) page._locatorHandlers.delete(locator);
      const log = ['found ' + locator + ', intercepting action to run the handler'];
      const failed = (obs, reason, timedOut) => {
        if (obs?.preview) log.push('locator resolved to visible ' + obs.preview);
        return failure({log, blocked:true}, reason, timedOut);
      };
      let timer;
      try {
        const callback = entry.handler(locator);
        if (deadline === Infinity) await callback;
        else await Promise.race([callback, new Promise((_, reject) => {
          timer = setTimeout(() => reject(failed(null, undefined, true)), Math.max(1, deadline - performance.now()));
        })]);
      } finally { clearTimeout(timer); }
      if (!entry.noWaitAfter) {
        log.push('locator handler has finished, waiting for ' + locator + ' to be hidden');
        const timeout = deadline === Infinity ? 0 : Math.max(1, Math.ceil(deadline - performance.now()));
        await pollAssertion(locator, {expression:'to.be.hidden', structured:true, timeout}, signal, failed);
      }
    }
  } finally { page._checkingHandlers = false; }
}

export async function pollAssertion(actual, spec, signal, failure) {
  const {timeout} = spec;
  const deadline = timeout === 0 ? Infinity : performance.now() + timeout;
  let delay = 15, last;
  for (;;) {
    if (signal?.aborted) {
      const detail = 'operation was aborted: ' + abortMessage(signal);
      throw failure({...last, log: [detail]}, last ? undefined : detail);
    }
    const owner = actual._page ?? actual;
    if (failure && owner._locatorHandlers?.size && !owner._checkingHandlers)
      await checkHandlers(owner, deadline, signal, failure);
    const left = timeout ? Math.max(1, Math.ceil(deadline - performance.now())) : 0;
    const final = timeout && (left <= 80 || timeout <= 100);
    const slice = {...spec, timeout: left, totalTimeout: timeout};
    if (!final) slice.sliceMs = 80;
    try {
      await actual._assert(slice);
      if (signal?.aborted) continue;
      return;
    } catch (error) {
      const message = error.message.replace(/^expect: /, '');
      const failed = '__blood_expect_failed__:';
      if (failure && message.startsWith(failed)) {
        const obs = JSON.parse(message.slice(failed.length));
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
      if (failure && message.length > RETRY_PREFIX.length) last = JSON.parse(message.slice(RETRY_PREFIX.length));
      if (!signal?.aborted) await sleep(Math.min(delay, Math.max(1, deadline - performance.now())));
      delay = Math.min(40, delay + 10);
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
  if (!partial && eKeys.length !== filterKeys(actual).length) return false;
  return eKeys.every(k => Object.hasOwn(actual, k) && deepEqual(actual[k], expected[k], strict, partial, seenA, seenB));
}

const matches = (actual, expected, partial = false) => deepEqual(actual, expected, false, partial);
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
  toBeGreaterThan: (a, b) => a > b, toBeGreaterThanOrEqual: (a, b) => a >= b,
  toBeLessThan: (a, b) => a < b, toBeLessThanOrEqual: (a, b) => a <= b,
  toBeCloseTo: (a, b, n = 2) => a === b || Math.abs(a - b) < 0.5 * 10 ** -n,
  toMatch: (a, b) => {
    if (typeof a !== 'string') throw TypeError('Matcher value must be a string');
    if (typeof b !== 'string' && !(b instanceof RegExp)) throw TypeError('Expected value must be a string or regular expression');
    return typeof b === 'string' ? a.includes(b) : regexpMatches(a, b);
  },
  toContain: (a, b) => typeof a === 'string' ? a.includes(b) : Array.from(a).includes(b),
  toContainEqual: (a, b) => Array.from(a).some(v => matches(v, b)),
  toHaveProperty(a, path, ...v) {
    if (a == null) return false;
    for (const k of Array.isArray(path) ? path : path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
      if (a == null || !(k in Object(a))) return false;
      a = a[k];
    }
    return !v.length || matches(a, v[0]);
  },
};

function verify(pass, key, actual, expected, isNot, message) {
  if (Boolean(pass) !== isNot) return;
  const error = new assert.AssertionError({actual, expected, operator: (isNot ? 'not.' : '') + key, message});
  error.matcherResult = {name: key, pass: Boolean(pass), actual, expected, message: () => error.message};
  throw error;
}

async function poll(callback, {intervals = [100, 250, 500, 1000], timeout = 5000}) {
  const deadline = performance.now() + timeout;
  let attempt = 0;
  while (true) {
    try { return await callback(); } catch (error) {
      const delay = intervals[Math.min(attempt++, intervals.length - 1)] ?? 100;
      const left = deadline - performance.now();
      if (timeout && left <= 0) throw error;
      await sleep(timeout ? Math.min(delay, left) : delay);
    }
  }
}

function createExpect(defaults = {}, custom = {}) {
  const api = (actual, msg) => chain(actual, typeof msg === 'string' ? msg : msg?.message, defaults);
  function chain(actual, message, opts) {
    const isNot = Boolean(opts.isNot);
    const fail = err => {
      const bucket = opts.soft && softErrors.getStore();
      if (!bucket) throw err;
      bucket.push(err);
    };
    function run(value, key, args) {
      if (Object.hasOwn(custom, key)) {
        const result = custom[key].call({isNot, equals: matches}, value, ...args);
        const verifyCustom = r => verify(r.pass, key, value, args[0], isNot, r.message?.());
        return result?.then ? result.then(verifyCustom) : verifyCustom(result);
      }
      if (Object.hasOwn(states, key) || Object.hasOwn(values, key)) {
        if (key === 'toContainClass') {
          if (args[0] instanceof RegExp) throw TypeError('"expected" argument in toContainClass cannot be a RegExp value');
          if (Array.isArray(args[0]) && args[0].some(v => v instanceof RegExp))
            throw TypeError('"expected" argument in toContainClass cannot contain RegExp values');
        }
        const frame = new Error().stack.split('\n').find(line => line.trim().startsWith('at ') && !line.includes(import.meta.url));
        return browserMatcher(value, key, args, isNot, opts, frame);
      }
      if (key === 'toHaveScreenshot') {
        if (args.length > 1) throw TypeError('Screenshot comparison options are unsupported');
        return import('./expect-screenshot.js').then(({matchScreenshot}) => matchScreenshot(value, args[0], isNot));
      }
      if (key === 'toPass') return poll(value, args[0] || {});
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
      if (key === 'not') return chain(actual, message, {...opts, isNot: !isNot});
      if (key === 'resolves' || key === 'rejects') return chain(actual, message, {...opts, promise: key});
      return (...args) => {
        try {
          let result;
          if (opts.poll) result = poll(async () => run(await actual(), key, args), opts);
          else if (opts.promise) {
            const promise = typeof actual === 'function' ? actual() : actual;
            if (!promise?.then) throw TypeError('Expected a promise');
            result = Promise.resolve(promise).then(
              value => { if (opts.promise === 'rejects') assert.fail('Expected rejected promise, received ' + util.inspect(value)); return run(value, key, args); },
              error => { if (opts.promise === 'resolves') throw error; return run(error, key, args); },
            );
          } else result = run(actual, key, args);
          if (result?.then) return result.catch(fail);
          return result;
        } catch (e) { return fail(e); }
      };
    }});
  }
  return Object.assign(api, {
    soft: (a, msg) => chain(a, msg, {...defaults, soft: true}),
    poll: (fn, opts) => chain(fn, opts?.message, {...defaults, ...opts, poll: true}),
    configure: opts => createExpect({...defaults, ...opts}, custom),
    extend: extra => createExpect(defaults, {...custom, ...extra}),
    any: Ctor => {
      if (typeof Ctor !== 'function')
        throw new Error('any() expects to be passed a constructor function. Please pass one or use anything() to match any object.');
      return {[asymmetric]: v => v instanceof Ctor || (v != null && v.constructor === Ctor)};
    },
    anything: () => ({[asymmetric]: v => v != null}),
    objectContaining: obj => {
      if (typeof obj !== 'object' || obj === null)
        throw new Error("You must provide an object to ObjectContaining, not '" + (obj === null ? 'null' : typeof obj) + "'.");
      return {[asymmetric]: v => v != null && typeof v === 'object' && matches(v, obj, true)};
    },
    arrayContaining: arr => ({[asymmetric]: v => Array.isArray(v) && arr.every(item => v.some(x => matches(x, item)))}),
    arrayOf: item => ({[asymmetric]: v => Array.isArray(v) && v.every(x => matches(x, item))}),
    stringContaining: s => ({[asymmetric]: v => typeof v === 'string' && v.includes(s)}),
    stringMatching: re => ({[asymmetric]: v => typeof v === 'string' && new RegExp(re).test(v)}),
    closeTo: (v, n) => {
      if (typeof v !== 'number') throw new Error('Expected is not a Number');
      return {[asymmetric]: actual => predicates.toBeCloseTo(actual, v, n)};
    },
  });
}
export const expect = createExpect();
