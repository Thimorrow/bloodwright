import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual, inspect } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';

const softErrors = new AsyncLocalStorage();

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
  toBeVisible: ['visible', 'hidden'], toBeHidden: ['hidden'], toBeAttached: ['attached','detached'],
  toBeChecked: ['checked'], toBeEnabled: ['enabled','disabled'], toBeDisabled: ['disabled'],
  toBeEditable: ['editable','readonly'], toBeFocused: ['focused'], toBeEmpty: ['empty'],
  toBeInViewport: ['in.viewport'],
};
const values = {
  toMatchAriaSnapshot:'aria', toHaveText: 'text', toContainText: 'text', toHaveId: 'id', toHaveClass: 'class',
  toContainClass:'class', toHaveValue:'value', toHaveValues:'values', toHaveRole:'role',
  toHaveAccessibleName:'accessible.name', toHaveAccessibleDescription:'accessible.description',
  toHaveAccessibleErrorMessage:'accessible.error.message', toHaveTitle:'title', toHaveURL:'url',
  toHaveAttribute:'attribute', toHaveCSS:'css', toHaveJSProperty:'property', toHaveCount:'count',
};
function textMatcher(value, options, normalizeWhiteSpace, matchSubstring) {
  const flags = {normalizeWhiteSpace, matchSubstring, ignoreCase: options?.ignoreCase};
  if (value instanceof RegExp) return {...flags, regexSource:value.source, regexFlags:value.flags};
  if (typeof value !== 'string') throw TypeError('Expected string or regular expression');
  return {...flags, string:value};
}

async function browserMatcher(actual, key, args, isNot, defaults) {
  if (typeof actual?._assert !== 'function') throw TypeError(key + ' requires a Page or Locator');
  const spec = {isNot};
  let [expected, options] = args;
  if (key in states) {
    options = expected;
    const [normal, opposite] = states[key];
    spec.expression = 'to.be.' + (opposite && options?.[normal] === false ? opposite : normal);
    if (key === 'toBeChecked') spec.expectedValue = {checked: options?.checked, indeterminate: options?.indeterminate};
    if (key === 'toBeInViewport') spec.expectedNumber = options?.ratio ?? 0;
  } else {
    let name = values[key];
    if (['attribute','css','property'].includes(name)) {
      spec.expressionArg = expected;
      if (name !== 'attribute' || typeof options === 'string' || options instanceof RegExp) {
        expected = args[1];
        options = args[2];
        if (name === 'attribute') name += '.value';
      }
    }
    spec.expression = 'to.have.' + name;
    if (name === 'aria') {
      if (typeof expected !== 'string') throw TypeError('Expected an ARIA template string');
      spec.expression = 'to.match.aria';
      spec.template = expected;
    } else if (name === 'count') {
      if (!Number.isSafeInteger(expected)) throw TypeError('Expected an integer count');
      spec.expectedNumber = expected;
    } else if (name === 'property') {
      spec.expectedValue = expected;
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
  spec.timeout = options?.timeout ?? defaults.timeout ?? 5000;
  if (!Number.isSafeInteger(spec.timeout) || spec.timeout < 0) throw TypeError('Expected a non-negative timeout');
  return actual._assert(spec);
}

const asymmetric = Symbol('asymmetric');
const matches = (actual, expected, partial = false, seen = new Map()) => {
  if (expected?.[asymmetric]) return expected[asymmetric](actual);
  if (isDeepStrictEqual(actual, expected)) return true;
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
  if (!(Array.isArray(expected) || Object.getPrototypeOf(expected) === Object.prototype)) return false;
  if (Array.isArray(actual) !== Array.isArray(expected)) return false;
  if (seen.has(expected)) return seen.get(expected) === actual;
  seen.set(expected, actual);
  const definedKeys = obj => Object.keys(obj).filter(k => obj[k] !== undefined);
  const keys = partial ? Object.keys(expected) : definedKeys(expected);
  return (partial || keys.length === definedKeys(actual).length) &&
      keys.every(k => Object.hasOwn(actual, k) && matches(actual[k], expected[k], partial, seen));
};
const regexpMatches = (a, re) => new RegExp(re.source,re.flags).test(a);
function errorMatches(error, expected) {
  if (expected === undefined) return true;
  if (typeof expected === 'function') return error instanceof expected;
  const message = String(error?.message ?? error);
  if (expected instanceof RegExp) return regexpMatches(message, expected);
  if (typeof expected === 'string') return message.includes(expected);
  return expected instanceof Error ? message === expected.message : matches(error, expected);
}
const predicates = {
  toBe: Object.is, toEqual: (a, b) => matches(a,b), toStrictEqual: isDeepStrictEqual,
  toMatchObject: (a,b) => matches(a,b,true),
  toBeTruthy: a => !!a, toBeFalsy: a => !a, toBeDefined: a => a !== undefined,
  toBeUndefined: a => a === undefined, toBeNull: a => a === null, toBeNaN: Number.isNaN,
  toHaveLength: (a,b) => a.length === b, toBeInstanceOf: (a,b) => a instanceof b,
  toBeGreaterThan: (a,b) => a>b, toBeGreaterThanOrEqual: (a,b) => a>=b,
  toBeLessThan: (a,b) => a<b, toBeLessThanOrEqual: (a,b) => a<=b,
  toBeCloseTo: (a,b,n=2) => a === b || Math.abs(a-b) < 0.5 * 10 ** -n,
  toMatch: (a,b) => typeof b === 'string' ? a.includes(b) : regexpMatches(a,b),
  toContain: (a,b) => typeof a === 'string' ? a.includes(b) : Array.from(a).includes(b),
  toContainEqual: (a,b) => Array.from(a).some(v => matches(v,b)),
  toHaveProperty(a, path, ...v) {
    for (const k of Array.isArray(path) ? path : path.replace(/\[(\d+)\]/g,'.$1').split('.')) {
      if (a == null || !(k in Object(a))) return false;
      a = a[k];
    }
    return !v.length || matches(a,v[0]);
  },
};
function verify(pass, key, actual, expected, isNot, message) {
  if (Boolean(pass) !== isNot) return;
  throw new assert.AssertionError({actual, expected, operator: (isNot ? 'not.' : '') + key, message});
}

async function poll(callback, {intervals = [100, 250, 500, 1000], timeout = 5000}) {
  const deadline = performance.now() + timeout;
  let attempt = 0;
  while (true) {
    try { return await callback(); } catch (error) {
      const delay = intervals[Math.min(attempt++, intervals.length - 1)] ?? 100;
      const left = deadline - performance.now();
      if (timeout && left <= 0) throw error;
      await sleep(timeout ? Math.min(delay,left) : delay);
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
      if (Object.hasOwn(custom,key)) {
        const result = custom[key].call({isNot, equals:matches}, value, ...args);
        const verifyCustom = r => verify(r.pass,key,value,args[0],isNot,r.message?.());
        return result?.then ? result.then(verifyCustom) : verifyCustom(result);
      }
      if (Object.hasOwn(states,key) || Object.hasOwn(values,key))
        return browserMatcher(value, key, args, isNot, opts);
      if (key === 'toPass') return poll(value, args[0] || {});
      if (key === 'toBeOK') return verify(value.ok(),key,value.status(),true,isNot,message);
      if (key === 'toThrow' || key === 'toThrowError') {
        if (opts.promise === 'rejects') return verify(errorMatches(value,args[0]),key,value,args[0],isNot,message);
        if (typeof value !== 'function') throw TypeError('Expected a function');
        let thrown = false, error;
        try { value(); } catch (e) { thrown = true; error = e; }
        return verify(thrown && errorMatches(error,args[0]),key,error,args[0],isNot,message);
      }
      if (!Object.hasOwn(predicates,key)) throw TypeError('Unsupported matcher ' + key);
      return verify(predicates[key](value,...args), key, value, args[0], isNot, message);
    }
    return new Proxy({}, {get(_, key) {
      if (key === 'then' || typeof key === 'symbol') return undefined;
      if (key === 'not') return chain(actual,message,{...opts,isNot:!isNot});
      if (key === 'resolves' || key === 'rejects') return chain(actual,message,{...opts,promise:key});
      return (...args) => {
        try {
          let result;
          if (opts.poll) result = poll(async () => run(await actual(), key, args), opts);
          else if (opts.promise) {
            const promise = typeof actual === 'function' ? actual() : actual;
            if (!promise?.then) throw TypeError('Expected a promise');
            result = Promise.resolve(promise).then(
              value => { if (opts.promise === 'rejects') assert.fail('Expected rejected promise, received ' + inspect(value)); return run(value,key,args); },
              error => { if (opts.promise === 'resolves') throw error; return run(error,key,args); },
            );
          } else result = run(actual,key,args);
          if (result?.then) return result.catch(fail);
          return result;
        } catch (e) { return fail(e); }
      };
    }});
  }
  return Object.assign(api, {
    soft: (a,msg) => chain(a,msg,{...defaults,soft:true}),
    poll: (fn,opts) => chain(fn,opts?.message,{...defaults,...opts,poll:true}),
    configure: opts => createExpect({...defaults,...opts},custom),
    extend: extra => createExpect(defaults,{...custom,...extra}),
    any: Ctor => ({[asymmetric]: v => v instanceof Ctor || (v != null && v.constructor === Ctor)}),
    anything: () => ({[asymmetric]: v => v != null}),
    objectContaining: obj => ({[asymmetric]: v => matches(v,obj,true)}),
    arrayContaining: arr => ({[asymmetric]: v => Array.isArray(v) && arr.every(item => v.some(x => matches(x,item)))}),
    stringContaining: s => ({[asymmetric]: v => typeof v === 'string' && v.includes(s)}),
    stringMatching: re => ({[asymmetric]: v => typeof v === 'string' && new RegExp(re).test(v)}),
    closeTo: (v,n) => ({[asymmetric]: actual => predicates.toBeCloseTo(actual,v,n)}),
  });
}
export const expect = createExpect();
