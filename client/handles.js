import { customEngines } from './locators.js';
import { strictQuery, waitForSelector } from './selector-wait.js';
import { TimeoutError, throwIfAborted } from './errors.js';
import { setTimeout as delay } from 'node:timers/promises';

const HOP = Object.prototype.hasOwnProperty;
const TO_STRING = Object.prototype.toString;

const TYPED_ARRAYS = {
  Int8Array: typeof Int8Array !== 'undefined' ? Int8Array : null,
  Uint8Array: typeof Uint8Array !== 'undefined' ? Uint8Array : null,
  Uint8ClampedArray: typeof Uint8ClampedArray !== 'undefined' ? Uint8ClampedArray : null,
  Int16Array: typeof Int16Array !== 'undefined' ? Int16Array : null,
  Uint16Array: typeof Uint16Array !== 'undefined' ? Uint16Array : null,
  Int32Array: typeof Int32Array !== 'undefined' ? Int32Array : null,
  Uint32Array: typeof Uint32Array !== 'undefined' ? Uint32Array : null,
  Float16Array: typeof Float16Array !== 'undefined' ? Float16Array : null,
  Float32Array: typeof Float32Array !== 'undefined' ? Float32Array : null,
  Float64Array: typeof Float64Array !== 'undefined' ? Float64Array : null,
  BigInt64Array: typeof BigInt64Array !== 'undefined' ? BigInt64Array : null,
  BigUint64Array: typeof BigUint64Array !== 'undefined' ? BigUint64Array : null,
};

const ERROR_CTORS = {
  Error,
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
  AggregateError: typeof AggregateError !== 'undefined' ? AggregateError : null,
};

const kHandleState = Symbol('bloodHandleState');
const kRequest = Symbol('bloodHandleRequest');
const kPage = Symbol('bloodHandlePage');
const kAdoptions = Symbol('bloodHandleAdoptions');

function bytesToBase64(bytes) {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

function base64ToBytes(b64) {
  const buf = Buffer.from(b64, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function isErrorValue(value) {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Error) return true;
  if (typeof Error.isError === 'function' && Error.isError(value)) return true;
  const tag = TO_STRING.call(value);
  return tag === '[object Error]' || tag === '[object DOMException]';
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPageClosed(page) {
  return typeof page?.isClosed === 'function' && page.isClosed();
}

function encodeValue(value, visited, nextId, page, location = '') {
  if (value === undefined) return { v: 'undefined' };
  if (value === null) return null;
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return value;
  if (t === 'bigint') return { bi: value.toString() };
  if (t === 'number') {
    if (Number.isNaN(value)) return { v: 'NaN' };
    if (value === Infinity) return { v: 'Infinity' };
    if (value === -Infinity) return { v: '-Infinity' };
    if (Object.is(value, -0)) return { v: '-0' };
    return value;
  }
  if (t === 'function') {
    if (visited.register) return {callback:visited.register(value)};
    const where = location ? ' at position "' + location + '"' : '';
    throw TypeError('Attempting to serialize unexpected value' + where + ': ' + String(value).replace(/\{\s+\}/g, '{}'));
  }
  if (t === 'symbol') return { v: 'undefined' };

  if (value instanceof JSHandle) {
    const state = value[kHandleState];
    if (page && state.page !== page) {
      throw new Error('JSHandles can be evaluated only in the context they were created!');
    }
    if (state.disposed) {
      throw new Error('JSHandle is disposed: no object with guid ' + state.id);
    }
    const wire = { h: state.id };
    if (state.frame !== visited.frame) {
      if (!state.isElement) throw Error('JSHandles can be evaluated only in the context they were created!');
      if (state.frame?._remote || visited.frame?._remote)
        throw Error('Unable to adopt element handle from a different document');
      visited.adoptions.push({wire,frame:state.frame});
    }
    return wire;
  }

  if (visited.has(value)) return { ref: visited.get(value) };

  const tag = TO_STRING.call(value);
  if (tag === '[object Date]') {
    const ms = Date.prototype.getTime.call(value);
    return { d: Number.isNaN(ms) ? 'Invalid Date' : Date.prototype.toISOString.call(value) };
  }
  if (tag === '[object RegExp]') {
    return { r: { p: value.source, f: value.flags } };
  }
  if (tag === '[object URL]') {
    return { u: value.toString() };
  }
  if (isErrorValue(value)) {
    const id = nextId();
    visited.set(value, id);
    const e = {
      n: String(value.name ?? 'Error'),
      m: String(value.message ?? ''),
    };
    if (typeof value.stack === 'string') e.s = value.stack;
    if (HOP.call(value, 'cause')) {
      e.c = encodeValue(value.cause, visited, nextId, page);
    }
    if (Array.isArray(value.errors)) {
      e.es = value.errors.map(item => encodeValue(item, visited, nextId, page));
    }
    return { e, id };
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (tag === '[object DataView]') {
      return { dv: bytesToBase64(bytes) };
    }
    // Map Node Buffer instances to Uint8Array so browsers can reconstruct them.
    const rawKind = value.constructor?.name || 'Uint8Array';
    const kind = Buffer.isBuffer(value) ? 'Uint8Array' : rawKind;
    return { ta: { k: kind, b: bytesToBase64(bytes) } };
  }
  if (tag === '[object ArrayBuffer]') {
    return { ab: bytesToBase64(new Uint8Array(value)) };
  }
  if (Array.isArray(value)) {
    const id = nextId();
    visited.set(value, id);
    const arr = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      arr[i] = encodeValue(value[i], visited, nextId, page, location + '[' + i + ']');
    }
    return { a: arr, id };
  }
  if (typeof value.toJSON === 'function' && !isPlainObject(value)) {
    const json = value.toJSON();
    if (json !== value) {
      return encodeValue(json, visited, nextId, page);
    }
  }
  const id = nextId();
  visited.set(value, id);
  const entries = [];
  for (const k of Object.keys(value)) {
    const prop = value[k];
    entries.push([k, encodeValue(prop, visited, nextId, page, location ? location + '.' + k : k)]);
  }
  return { o: entries, id };
}

export function serializeArgument(value, page, frame, register) {
  let counter = 0;
  const visited = new Map();
  visited.register = register;
  visited.frame = frame;
  visited.adoptions = [];
  const wire = encodeValue(value, visited, () => ++counter, page);
  if (visited.adoptions.length) wire[kAdoptions] = visited.adoptions;
  return wire;
}

function evaluationArgument(page, arg, frame) {
  return page._evaluationCallbacks(register => serializeArgument(arg, page, frame, register), frame);
}

function decodeValue(wire, refs) {
  if (wire === null || typeof wire !== 'object') return wire;
  if (HOP.call(wire, 'v')) {
    const v = wire.v;
    if (v === 'undefined') return undefined;
    if (v === 'NaN') return NaN;
    if (v === 'Infinity') return Infinity;
    if (v === '-Infinity') return -Infinity;
    if (v === '-0') return -0;
    throw new Error('Unknown special value: ' + String(v));
  }
  if (HOP.call(wire, 'ref')) {
    if (!refs.has(wire.ref)) throw new Error('Invalid cyclic value reference: ' + wire.ref);
    return refs.get(wire.ref);
  }
  if (HOP.call(wire, 'bi')) return BigInt(wire.bi);
  if (HOP.call(wire, 'd')) return new Date(wire.d);
  if (HOP.call(wire, 'r')) return new RegExp(wire.r.p, wire.r.f);
  if (HOP.call(wire, 'u')) return new URL(wire.u);
  if (HOP.call(wire, 'ab')) {
    const bytes = base64ToBytes(wire.ab);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return copy.buffer;
  }
  if (HOP.call(wire, 'dv')) {
    const bytes = base64ToBytes(wire.dv);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new DataView(copy.buffer, copy.byteOffset, copy.byteLength);
  }
  if (HOP.call(wire, 'ta')) {
    const Ctor = TYPED_ARRAYS[wire.ta.k];
    if (!Ctor) throw new Error('Unsupported typed array: ' + wire.ta.k);
    const bytes = base64ToBytes(wire.ta.b);
    const aligned = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(aligned).set(bytes);
    return new Ctor(aligned);
  }
  if (HOP.call(wire, 'e')) {
    const spec = wire.e;
    let err;
    if (spec.n === 'AggregateError' && ERROR_CTORS.AggregateError) {
      err = new ERROR_CTORS.AggregateError([], spec.m);
    } else {
      const Ctor = HOP.call(ERROR_CTORS, spec.n) && ERROR_CTORS[spec.n] ? ERROR_CTORS[spec.n] : Error;
      err = new Ctor(spec.m);
      if (spec.n && err.name !== spec.n) err.name = spec.n;
    }
    if (typeof spec.s === 'string') err.stack = spec.s;
    if (HOP.call(wire, 'id')) refs.set(wire.id, err);
    if (HOP.call(spec, 'c')) {
      Object.defineProperty(err, 'cause', {
        value: decodeValue(spec.c, refs),
        writable: true,
        enumerable: false,
        configurable: true,
      });
    }
    if (Array.isArray(spec.es)) {
      err.errors = spec.es.map(item => decodeValue(item, refs));
    }
    return err;
  }
  if (HOP.call(wire, 'a')) {
    const arr = new Array(wire.a.length);
    if (HOP.call(wire, 'id')) refs.set(wire.id, arr);
    for (let i = 0; i < wire.a.length; i++) {
      arr[i] = decodeValue(wire.a[i], refs);
    }
    return arr;
  }
  if (HOP.call(wire, 'o')) {
    const obj = {};
    if (HOP.call(wire, 'id')) refs.set(wire.id, obj);
    for (let i = 0; i < wire.o.length; i++) {
      const entry = wire.o[i];
      Object.defineProperty(obj, entry[0], {
        value: decodeValue(entry[1], refs),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return obj;
  }
  throw new Error('Unsupported serialized value from Blood driver');
}

// WebKit names special numbers in the description only.
export function remoteValue({type,value,unserializableValue,description}) {
  if (type === 'undefined') return undefined;
  const special = unserializableValue ?? (type === 'number' ? description : undefined);
  if (type === 'bigint') return BigInt((special ?? description).replace(/n$/,''));
  return ['NaN','Infinity','-Infinity','-0'].includes(special) ? Number(special) : value;
}

export function parseResult(wire) {
  return decodeValue(wire, new Map());
}

export function toThrownError(wire) {
  const value = parseResult(wire);
  if (value instanceof Error) {
    // Native promise rejections (e.g. WebKit fetch) may have no page
    // stack. Preserve the exception type in the diagnostic in that case.
    if (wire.e.s === undefined && value.name !== 'Error' && !value.message.startsWith(value.name + ':'))
      value.message = value.toString();
    return value;
  }
  const err = new Error(value === undefined ? 'undefined' : String(value));
  err.value = value;
  return err;
}

// Errors that page code produced, and lookups that found no element before
// any page code ran. The messages alone cannot tell these cases apart.
const pageErrors = new WeakSet(), noMatch = new WeakSet();
export const isPageError = error => pageErrors.has(error);
export const isNoMatch = error => noMatch.has(error);

function parseEnvelope(raw) {
  const envelope = JSON.parse(raw);
  if (!envelope || typeof envelope.ok !== 'boolean') {
    throw new Error('Invalid handle response from Blood driver');
  }
  if (!envelope.ok) {
    const error = toThrownError(envelope.error);
    (envelope.missing ? noMatch : pageErrors).add(error);
    throw error;
  }
  return envelope;
}

// Page code may run for a long time. The driver replies early so that other
// commands, for example from an exposed function, can run in between.
let nextRun = 0;
async function run(request, method, selector, payload) {
  const key = 'r' + ++nextRun;
  const temporary = [];
  try {
    // Resolve only actual handle references, never properties in user data.
    for (const {wire,frame} of payload.arg?.[kAdoptions] ?? []) {
      if (frame?.isDetached()) throw Error('Frame was detached');
      const raw = await request('handle.adoptElement',frame?._id ?? '',JSON.stringify({id:wire.h}));
      wire.h = JSON.parse(raw).id;
      temporary.push(wire.h);
    }
    let env = parseEnvelope(await request(method, selector, JSON.stringify({...payload,key})));
    while (env.pending) env = parseEnvelope(await request('handle.poll', '', JSON.stringify({key})));
    return env;
  } finally {
    if (temporary.length) await request('handle.dispose','',JSON.stringify({ids:temporary})).catch(() => {});
  }
}

export function checkEvaluationOptions(count, options) {
  if (count > 3 || (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options))))
    throw Error('Too many arguments. If you need to pass more than 1 argument to the function wrap them in an object.');
}

export function encodeFunctionOrExpression(pageFunction, allowString) {
  if (typeof pageFunction === 'function') {
    return { fn: pageFunction.toString(), isExpr: false };
  }
  if (allowString && typeof pageFunction === 'string') {
    return { fn: pageFunction, isExpr: true };
  }
  if (allowString && ['number', 'boolean', 'bigint'].includes(typeof pageFunction))
    return { fn: String(pageFunction), isExpr: true };
  throw new TypeError(allowString ? 'Expected function or expression' : 'Expected function');
}

function validateTimeout(timeout, fallback) {
  if (timeout === undefined) return fallback;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0) {
    throw new TypeError('timeout must be a non-negative finite number');
  }
  return timeout;
}

function wrapHandle(page, request, desc) {
  if (desc === null) return null;
  if (!desc || typeof desc.id !== 'string' || typeof desc.isElement !== 'boolean') {
    throw new Error('Invalid handle descriptor from Blood driver');
  }
  return desc.isElement
    ? new ElementHandle(page, request, desc)
    : new JSHandle(page, request, desc);
}

function assertAlive(handle) {
  if (handle[kHandleState].disposed) {
    throw new Error('JSHandle is disposed');
  }
}

export class JSHandle {
  constructor(page, request, descriptor) {
    this[kPage] = page;
    this[kRequest] = request;
    this[kHandleState] = {
      page,
      frame: request.frame,
      id: descriptor.id,
      isElement: !!descriptor.isElement,
      tagName: descriptor.tagName,
      preview: typeof descriptor.preview === 'string' ? descriptor.preview : 'JSHandle@object',
      disposed: false,
    };
    // Track actual remote handle ownership when an upstream fixture enables
    // leak checking. The production client does not retain these handles.
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && globalThis.leakedJSHandles instanceof Map) {
      this.worldNameForTest = () => 'main';
      this.preview = () => this.toString();
      const allocated = new Error('JSHandle allocated');
      Error.captureStackTrace(allocated, JSHandle);
      globalThis.leakedJSHandles.set(this, allocated);
    }
  }

  asElement() {
    return null;
  }

  toString() {
    return this[kHandleState].preview;
  }

  _frame() { return this[kHandleState].frame; }

  async evaluate(pageFunction, ...args) {
    assertAlive(this);
    checkEvaluationOptions(arguments.length, args[1]);
    const { fn, isExpr } = encodeFunctionOrExpression(pageFunction, true);
    const payload = args.length > 0 && args[0] !== undefined
      ? { id: this[kHandleState].id, fn, arg: args[1]?.exposeFunctions ? await evaluationArgument(this[kPage], args[0], this[kHandleState].frame) : serializeArgument(args[0], this[kPage], this[kHandleState].frame) }
      : { id: this[kHandleState].id, fn };
    if (isExpr) payload.isExpr = true;
    const env = await run(this[kRequest], 'handle.call', '', payload);
    if (this[kPage]._framesDirty) await this[kPage]._refreshDocument();
    return parseResult(env.value);
  }

  async evaluateHandle(pageFunction, ...args) {
    assertAlive(this);
    checkEvaluationOptions(arguments.length, args[1]);
    const { fn, isExpr } = encodeFunctionOrExpression(pageFunction, true);
    const payload = args.length > 0 && args[0] !== undefined
      ? { id: this[kHandleState].id, fn, arg: args[1]?.exposeFunctions ? await evaluationArgument(this[kPage], args[0], this[kHandleState].frame) : serializeArgument(args[0], this[kPage], this[kHandleState].frame) }
      : { id: this[kHandleState].id, fn };
    if (isExpr) payload.isExpr = true;
    const env = await run(this[kRequest], 'handle.callHandle', '', payload);
    return wrapHandle(this[kPage], this[kRequest], env.handle);
  }

  async getProperty(propertyName) {
    assertAlive(this);
    if (typeof propertyName !== 'string') throw new TypeError('Expected string property name');
    const payload = { id: this[kHandleState].id, name: propertyName };
    const env = parseEnvelope(await this[kRequest]('handle.getProperty', '', JSON.stringify(payload)));
    return wrapHandle(this[kPage], this[kRequest], env.handle);
  }

  async getProperties() {
    assertAlive(this);
    const payload = { id: this[kHandleState].id };
    const env = parseEnvelope(await this[kRequest]('handle.getProperties', '', JSON.stringify(payload)));
    const map = new Map();
    for (const [name, desc] of env.properties) {
      map.set(name, wrapHandle(this[kPage], this[kRequest], desc));
    }
    return map;
  }

  async jsonValue() {
    assertAlive(this);
    const payload = { id: this[kHandleState].id };
    const env = parseEnvelope(await this[kRequest]('handle.jsonValue', '', JSON.stringify(payload)));
    return parseResult(env.value);
  }

  async dispose() {
    const state = this[kHandleState];
    if (state.disposed) return;
    state.disposed = true;
    if (this.worldNameForTest) globalThis.leakedJSHandles?.delete(this);
    if (isPageClosed(this[kPage])) return;
    try {
      await this[kRequest]('handle.dispose', '', JSON.stringify({ id: state.id }));
    } catch (err) {
      if (isPageClosed(this[kPage]) || /Page is closed|Unknown or closed page/i.test(err?.message || '')) {
        return;
      }
      throw err;
    }
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}

let nextStateWait = 0;
const VALID_ELEMENT_STATES = new Set(['visible', 'hidden', 'stable', 'enabled', 'disabled', 'editable']);

async function waitForHandleState(handle, state, options = {}) {
  const { signal } = options;
  throwIfAborted(signal);
  const page = handle[kPage];
  const timeout = validateTimeout(options.timeout, page._timeout ?? page.context?.()?._timeout ?? 30000);
  const start = performance.now();
  const key = 'ws:' + ++nextStateWait;
  const payload = JSON.stringify({ key, id: handle[kHandleState].id, state });
  let finished = false;
  try {
    while (true) {
      throwIfAborted(signal);
      if (timeout && performance.now() - start >= timeout) {
        throw new TimeoutError('Timeout ' + timeout + 'ms exceeded');
      }
      const env = parseEnvelope(await handle[kRequest]('handle.waitForElementState', '', payload));
      if (!env.pending) {
        finished = true;
        return;
      }
      await delay(timeout ? Math.max(1, Math.min(20, timeout - (performance.now() - start))) : 20);
    }
  } finally {
    if (!finished && !isPageClosed(page)) {
      await handle[kRequest]('handle.cancelWait', '', JSON.stringify({ key })).catch(() => {});
    }
  }
}

async function frameIsVisible(frame) {
  if (!frame?.parentFrame()) return true;
  const owner = await frame.frameElement();
  try { return await owner.isVisible(); }
  finally { await owner.dispose(); }
}

export class ElementHandle extends JSHandle {
  async dispatchEvent(type, init = {}) {
    assertAlive(this);
    try { await this[kPage]._dispatchToElement(this, type, init); }
    finally { await this[kPage]._driver?._doSlowMo?.(this); }
  }
  async #resolveFrame(method) {
    assertAlive(this);
    const page = this[kPage];
    const id = await this[kRequest](method, '', JSON.stringify({id:this[kHandleState].id}));
    if (!id) return null;
    // A node can be adopted by a different page in this browser context.
    for (const candidate of page.context().pages()) {
      if (candidate === page || !candidate.mainFrame()._id || candidate._framesDirty)
        await candidate._refreshDocument();
      const frame = candidate.frames().find(frame => frame._id === id);
      if (frame) return frame;
    }
    return null;
  }
  contentFrame() { return this.#resolveFrame('handle.contentFrame'); }
  ownerFrame() { return this.#resolveFrame('handle.ownerFrame'); }
  asElement() {
    return this;
  }

  waitForSelector(selector, options) {
    return waitForSelector(this, this[kPage], selector, options);
  }

  async $(selector) {
    assertAlive(this);
    if (typeof selector !== 'string') throw new TypeError('Expected string selector');
    const payload = { id: this[kHandleState].id };
    const env = parseEnvelope(await this[kRequest]('handle.querySelector', selector, JSON.stringify(payload)));
    return wrapHandle(this[kPage], await this[kPage]._handleRequest(env, this[kRequest]), env.handle);
  }

  async $$(selector) {
    assertAlive(this);
    if (typeof selector !== 'string') throw new TypeError('Expected string selector');
    const payload = { id: this[kHandleState].id };
    const env = parseEnvelope(await this[kRequest]('handle.querySelectorAll', selector, JSON.stringify(payload)));
    const request = await this[kPage]._handleRequest(env, this[kRequest]);
    return env.handles.map(desc => wrapHandle(this[kPage], request, desc));
  }

  async $eval(selector, pageFunction, arg) {
    assertAlive(this);
    if (typeof selector !== 'string') throw new TypeError('Expected string selector');
    const { fn } = encodeFunctionOrExpression(pageFunction, false);
    const payload = { id: this[kHandleState].id, fn, arg: serializeArgument(arg, this[kPage], this[kHandleState].frame) };
    try {
      const env = await run(this[kRequest], 'handle.evalOnElement', selector, payload);
      return parseResult(env.value);
    } catch (error) {
      if (error.message === 'Error: failed to find element matching selector "' + selector + '"')
        error.message = 'Failed to find element matching selector "' + selector + '"';
      throw error;
    }
  }

  async $$eval(selector, pageFunction, arg) {
    assertAlive(this);
    if (typeof selector !== 'string') throw new TypeError('Expected string selector');
    const { fn } = encodeFunctionOrExpression(pageFunction, false);
    const payload = { id: this[kHandleState].id, fn, arg: serializeArgument(arg, this[kPage], this[kHandleState].frame) };
    const env = await run(this[kRequest], 'handle.evalOnElementAll', selector, payload);
    return parseResult(env.value);
  }

  async #read(op, arg) {
    assertAlive(this);
    const payload = arg === undefined
      ? { id: this[kHandleState].id, op }
      : { id: this[kHandleState].id, op, arg };
    const env = parseEnvelope(await this[kRequest]('handle.elementRead', '', JSON.stringify(payload)));
    return parseResult(env.value);
  }

  textContent() { return this.#read('textContent'); }
  innerHTML() { return this.#read('innerHTML'); }
  innerText() { return this.#read('innerText'); }
  getAttribute(name) {
    if (typeof name !== 'string') throw new TypeError('Expected string attribute name');
    return this.#read('getAttribute', name);
  }
  inputValue() { return this.#read('inputValue'); }
  isChecked() { return this.#read('isChecked'); }
  isDisabled() { return this.#read('isDisabled'); }
  isEditable() { return this.#read('isEditable'); }
  isEnabled() { return this.#read('isEnabled'); }
  async isHidden() { return !await this.isVisible(); }
  isVisible() { return this._visible(false); }
  async _visible(waiting) {
    if (!await this.#read('isVisible', waiting)) return false;
    return frameIsVisible(this[kHandleState].frame);
  }
  async boundingBox() {
    const box = await this.#read('boundingBox');
    if (!box) return null;
    for (let frame = this[kHandleState].frame; frame?.parentFrame(); frame = frame.parentFrame()) {
      const owner = await frame.frameElement();
      try {
        const origin = await owner.#read('boundingBox', true);
        if (!origin) return null;
        const {scaleX = 1, scaleY = 1} = origin;
        box.x = origin.x + box.x * scaleX;
        box.y = origin.y + box.y * scaleY;
        box.width *= scaleX;
        box.height *= scaleY;
      } finally { await owner.dispose(); }
    }
    return box;
  }

  async waitForElementState(state, options = {}) {
    assertAlive(this);
    if (!VALID_ELEMENT_STATES.has(state)) {
      throw new Error('Unsupported element state: ' + state);
    }
    await waitForHandleState(this, state, options);
  }

  async scrollIntoViewIfNeeded(options = {}) {
    try { await this.#scrollIntoView(options); }
    finally { await this[kPage]._driver?._doSlowMo?.(this); }
  }
  async #scrollIntoView(options) {
    assertAlive(this);
    const { signal } = options;
    throwIfAborted(signal);
    const page = this[kPage];
    const timeout = validateTimeout(options.timeout, page._timeout ?? page.context?.()?._timeout ?? 30000);
    const start = performance.now();
    let lastLog = '';
    const timeoutError = () => new TimeoutError(
      'elementHandle.scrollIntoViewIfNeeded: Timeout ' + timeout + 'ms exceeded.\nCall log:\n  - retrying scroll into view action' + (lastLog ? '\n  - ' + lastLog : '')
    );
    while (true) {
      throwIfAborted(signal);
      const elapsed = performance.now() - start;
      if (timeout && elapsed >= timeout) throw timeoutError();
      const remaining = timeout ? Math.max(1, timeout - elapsed) : 0;
      try {
        await waitForHandleState(this, 'stable', { timeout: remaining, signal });
      } catch (err) {
        if (err instanceof TimeoutError) throw timeoutError();
        throw err;
      }
      const env = parseEnvelope(await this[kRequest]('handle.scrollIntoViewIfNeeded', '', JSON.stringify({ id: this[kHandleState].id })));
      if (!env.retry) return;
      lastLog = env.retry;
      if (timeout && performance.now() - start >= timeout) throw timeoutError();
      await delay(timeout ? Math.max(1, Math.min(20, timeout - (performance.now() - start))) : 20);
    }
  }
}

// Page actions operate in the top-level probe. Borrow a same-origin node
// there for the duration of the action and always release the borrowed handle.
const remoteActions = new Set(['press','type','fill','focus','click','dblclick','hover','check','uncheck','setChecked','selectText']);
export function frameChain(frame) {
  const chain = [];
  for (; frame.parentFrame(); frame = frame.parentFrame()) chain.unshift(frame._id);
  return chain;
}
async function elementAction(handle, method, args) {
  assertAlive(handle);
  const page = handle[kPage];
  const {id, frame} = handle[kHandleState];
  if (frame?._remote && remoteActions.has(method)) {
    // No node can be borrowed across origins. Act in its own document.
    if (frame.isDetached()) throw Error('Frame was detached');
    return page[method]('internal:frames=' + JSON.stringify({chain:frameChain(frame), selector:'handle:' + id}), ...args);
  }
  const borrowed = handle[kHandleState].frame && await page.evaluateHandle(node => node, handle);
  try {
    return await page[method]('handle:' + (borrowed || handle)[kHandleState].id,...args);
  } finally {
    await borrowed?.dispose();
  }
}

for (const name of ['press','type','fill','focus','click','dblclick','tap','hover','check','uncheck','setChecked',
                    'setInputFiles','selectOption','selectText']) {
  ElementHandle.prototype[name] = function(...args) {
    return elementAction(this,name,args);
  };
}
ElementHandle.prototype.screenshot = function(options) {
  return elementAction(this,'_locatorScreenshot',[options]);
};

export function installHandles(page, request) {
  if (!page || typeof request !== 'function') {
    throw new TypeError('installHandles(page, request) requires a page and bound request function');
  }

  // A document cannot see the elements embedding it across origins. Name the
  // whole chain when their visibility matters for the result.
  function owners(frame, method, value) {
    if (!frame._remote || !(method === 'handle.waitForElementState' || method.startsWith('handle.read.is') ||
        (method === 'handle.elementRead' && /^is(Visible|Hidden)$/.test(JSON.parse(value).op)))) return undefined;
    return frameChain(frame);
  }

  // The driver names the frame if a selector continued beyond the document
  // that received the command. Its handles only work in that frame.
  async function requestFor(env, outer) {
    if (!env.frame) return outer;
    if (!page._networkFrames.has(env.frame)) await page._refreshDocument();
    const frame = page._networkFrames.get(env.frame);
    if (!frame) throw Error('Frame was detached');
    return frameRequest(frame);
  }
  page._handleRequest = requestFor;

  function frameRequest(frame, traceMethod) {
    if (!frame.parentFrame()) return request;
    const send = async (method, selector, value) => {
      if (frame.isDetached()) {
        if (method === 'handle.dispose') return;
        throw Error('Frame was detached');
      }
      try {
        return await request('handle.inFrame',JSON.stringify({frame:frame._id,method,traceMethod,selector,chain:owners(frame,method,value)}),value);
      } catch (error) {
        // Detachment may have happened while the command waited in the queue.
        if (frame.isDetached()) {
          if (method === 'handle.dispose') return;
          throw Error('Frame was detached', {cause:error});
        }
        if (/Missing injected script|Could not find object with given id|Cannot find execution context/.test(error.message))
          throw Error('Execution context was destroyed, most likely because of a navigation', {cause:error});
        throw error;
      }
    };
    send.frame = frame;
    return send;
  }

  async function queryHandles(selector, all, payload) {
    const method = all ? 'handle.elementHandles' : 'handle.elementHandle';
    const env = parseEnvelope(await request(method, selector, JSON.stringify(payload)));
    let send = request;
    if (env.frame) {
      // The driver resolved an opaque iframe. Only its document registry can
      // service subsequent operations on the returned handles.
      if (page._framesDirty || !page.frames().some(f => f._id === env.frame)) await page._refreshDocument();
      const frame = page.frames().find(f => f._id === env.frame);
      if (!frame) throw Error('Frame was detached');
      send = frameRequest(frame);
    }
    return all ? env.handles.map(desc => wrapHandle(page, send, desc)) : wrapHandle(page, send, env.handle);
  }

  let nextWait = 0;
  const activeWaits = new Set();
  let leaving = false;
  page._cancelWaits = () => {
    leaving = true;
    return Promise.all([...activeWaits].map(key => request('handle.cancelWait','',JSON.stringify({key}))));
  };
  async function waitForFunction(selector, pageFunction, arg, options = {}, path) {
    const {polling = 'raf', signal} = options;
    throwIfAborted(signal);
    if (polling !== 'raf' && (typeof polling !== 'number' || !Number.isFinite(polling)))
      throw new Error('Unknown polling option: ' + polling);
    if (typeof polling === 'number' && polling <= 0) throw new Error('Cannot poll with non-positive interval');
    const timeout = validateTimeout(options.timeout, page._timeout ?? page.context()._timeout ?? 30000);
    const start = performance.now();
    const key = String(++nextWait);
    const payload = JSON.stringify({key,...encodeFunctionOrExpression(pageFunction,true),arg:serializeArgument(arg,page),polling,path});
    let finished = false;
    activeWaits.add(key);
    try {
      while (true) {
        throwIfAborted(signal);
        if (leaving) throw Error('Target page, context or browser has been closed');
        if (timeout && performance.now()-start >= timeout) throw new TimeoutError('Timeout ' + timeout + 'ms exceeded');
        try {
          const raw = await request('handle.wait',selector,payload);
          const env = parseEnvelope(raw);
          if (!env.pending) {
            finished = true;
            return selector ? undefined : wrapHandle(page,request,env.handle);
          }
        } catch (err) {
          if (!/Execution context (was )?destroyed|Cannot find context|Could not find object with given id|Missing injected script/i.test(err.message)) throw err;
        }
        await delay(timeout ? Math.max(1,Math.min(25,timeout - performance.now()+start)) : 25);
      }
    } finally {
      activeWaits.delete(key);
      if (!finished && !page.isClosed()) await request('handle.cancelWait','',JSON.stringify({key})).catch(() => {});
    }
  }
  let nextRemote = 0;
  page._remotes = new Map();
  const methods = {
    // Console arguments stay in the browser until the first use of their handle.
    _remoteHandle(remote, preview) {
      const id = 'c:' + ++nextRemote + ':';
      const {objectId} = remote;
      page._remotes.set(id, objectId ? {objectId} : {wire:serializeArgument(remoteValue(remote),page)});
      return wrapHandle(page,request,{id,isElement:remote.subtype === 'node',preview});
    },
    async _dispatchToElement(element, type, init) {
      // The target selects the execution context. A DataTransfer or another
      // JSHandle must belong to it. Only the DOM element may be adopted.
      const owner = await element.ownerFrame();
      if (!owner) throw Error('Frame was detached');
      const frame = owner.parentFrame() ? owner : undefined;
      const arg = serializeArgument({element, init}, page, frame);
      await run(frameRequest(owner), 'handle.dispatchEvent', '', {type, arg});
    },
    async _frameRead(frame, method, selector, arg = '') {
      const result = await frameRequest(frame)('handle.read.' + method, selector, arg);
      if (method === 'isVisible' && result === 'true') return String(await frameIsVisible(frame));
      return result;
    },
    _frameContent(frame, includeShadow) {
      return frameRequest(frame)('handle.documentContent', '', String(!!includeShadow));
    },
    async _frameElement(frame) {
      const send = frameRequest(frame.parentFrame());
      const desc = JSON.parse(await send('handle.frameElement',frame._id,'{}'));
      return wrapHandle(page,send,desc);
    },
    async _frameQuery(frame, selector, all, {strict = false} = {}) {
      if (typeof selector !== 'string') throw TypeError('Expected string selector');
      const send = frameRequest(frame);
      const method = all ? 'handle.elementHandles' : 'handle.elementHandle';
      const env = parseEnvelope(await send(method,selector,JSON.stringify({strict,timeout:0,nullable:true})));
      const owner = await requestFor(env, send);
      return all ? env.handles.map(desc => wrapHandle(page,owner,desc)) : wrapHandle(page,owner,env.handle);
    },
    async _frameEvalOnSelector(frame, selector, all, pageFunction, arg) {
      if (typeof selector !== 'string') throw TypeError('Expected string selector');
      const {fn} = encodeFunctionOrExpression(pageFunction,false);
      const method = all ? 'handle.locatorEvaluateAll' : 'handle.locatorEvaluate';
      const payload = {fn,arg:serializeArgument(arg,page,frame),strict:false,timeout:0};
      const env = await run(frameRequest(frame),method,selector,payload);
      return parseResult(env.value);
    },
    async _evaluateInFrame(frame, pageFunction, arg, handle, options, traceMethod) {
      // The inspector announces a new frame before its execution world.
      // Resolve the new document first to avoid using a stale world.
      if (page._framesDirty) await page._refreshDocument();
      const loading = !page._loadStates.has('load') && page._pendingLoad;
      const payload = {...encodeFunctionOrExpression(pageFunction,true),arg:options?.exposeFunctions ? await evaluationArgument(page, arg, frame) : serializeArgument(arg,page,frame)};
      const method = handle ? 'handle.evaluateHandle' : 'handle.evaluate';
      const send = frameRequest(frame, traceMethod);
      const env = await run(send,method,'',payload);
      if ((loading && frame.parentFrame()) || page._framesDirty || frame.childFrames().length) await page._refreshDocument();
      // A subframe action can finish the top-level load. Publish its frame
      // tree and resolve that navigation before returning to the caller.
      if (loading && page._loadStates.has('load')) await loading.catch(() => {});
      return handle ? wrapHandle(page,send,env.handle) : parseResult(env.value);
    },
    waitForFunction(fn,arg,options) { return waitForFunction('',fn,arg,options); },
    _waitForFunction:waitForFunction,
    // Servicing an exposed function is protocol traffic, not a user
    // evaluation. Keep it off the screenshot path while an assertion polls.
    async _bindingEvaluate(fn, arg) {
      const payload = {...encodeFunctionOrExpression(fn, true), arg:serializeArgument(arg, page)};
      return parseResult((await run(request, 'binding.evaluate', '', payload)).value);
    },
    async evaluate(pageFunction, ...args) {
      checkEvaluationOptions(arguments.length, args[1]);
      const { fn, isExpr } = encodeFunctionOrExpression(pageFunction, true);
      const payload = args.length > 0 && args[0] !== undefined
        ? { fn, isExpr, arg: args[1]?.exposeFunctions ? await evaluationArgument(page, args[0]) : serializeArgument(args[0], page) }
        : { fn, isExpr };
      const env = await run(request, 'handle.evaluate', '', payload);
      if (page._children?.length) await page._refreshDocument();
      return parseResult(env.value);
    },

    async evaluateHandle(pageFunction, ...args) {
      checkEvaluationOptions(arguments.length, args[1]);
      const { fn, isExpr } = encodeFunctionOrExpression(pageFunction, true);
      const payload = args.length > 0 && args[0] !== undefined
        ? { fn, isExpr, arg: args[1]?.exposeFunctions ? await evaluationArgument(page, args[0]) : serializeArgument(args[0], page) }
        : { fn, isExpr };
      const env = await run(request, 'handle.evaluateHandle', '', payload);
      if (page._framesDirty) await page._refreshDocument();
      return wrapHandle(page, request, env.handle);
    },

    async $(selector, {strict = false} = {}) {
      if (typeof selector !== 'string') throw new TypeError('selector: expected string, got ' + typeof selector);
      if (strict) return strictQuery(page, selector);
      const checkWorld = customEngines().some(engine => engine.contentScript);
      return queryHandles(selector, false, {strict:false, timeout:0, checkWorld});
    },

    async $$(selector) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      return queryHandles(selector, true, {});
    },

    async $eval(selector, pageFunction, arg) {
      if (arguments.length > 3) throw Error('Too many arguments');
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const { fn } = encodeFunctionOrExpression(pageFunction, false);
      const payload = { fn, arg: serializeArgument(arg, page), strict: false, timeout: 0 };
      const env = await run(request, 'handle.locatorEvaluate', selector, payload);
      return parseResult(env.value);
    },

    async $$eval(selector, pageFunction, arg) {
      if (arguments.length > 3) throw Error('Too many arguments');
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const { fn } = encodeFunctionOrExpression(pageFunction, false);
      const payload = { fn, arg: serializeArgument(arg, page) };
      const env = await run(request, 'handle.locatorEvaluateAll', selector, payload);
      return parseResult(env.value);
    },

    async _locatorEvaluate(selector, pageFunction, arg, options) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const { fn } = encodeFunctionOrExpression(pageFunction, false);
      const timeout = validateTimeout(options?.timeout, 3000);
      const payload = { fn, arg: options?.exposeFunctions ? await evaluationArgument(page, arg) : serializeArgument(arg, page), strict: true, timeout };
      const env = await run(request, 'handle.locatorEvaluate', selector, payload);
      return parseResult(env.value);
    },

    async _locatorEvaluateAll(selector, pageFunction, arg) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const { fn } = encodeFunctionOrExpression(pageFunction, false);
      const payload = { fn, arg: serializeArgument(arg, page) };
      const env = await run(request, 'handle.locatorEvaluateAll', selector, payload);
      return parseResult(env.value);
    },

    async _locatorEvaluateHandle(selector, pageFunction, arg, options) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const { fn } = encodeFunctionOrExpression(pageFunction, false);
      const timeout = validateTimeout(options?.timeout, 3000);
      const payload = { fn, arg: options?.exposeFunctions ? await evaluationArgument(page, arg) : serializeArgument(arg, page), strict: true, timeout };
      const env = await run(request, 'handle.locatorEvaluateHandle', selector, payload);
      return wrapHandle(page, await requestFor(env, request), env.handle);
    },

    async _locatorElementHandle(selector, options) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      const timeout = validateTimeout(options?.timeout, 3000);
      return queryHandles(selector, false, {strict:true, timeout});
    },

    async _locatorElementHandles(selector) {
      if (typeof selector !== 'string') throw new TypeError('Expected string selector');
      return queryHandles(selector, true, {});
    },

    async _releaseAllHandles() {
      if (isPageClosed(page)) return;
      await request('handle.releaseAll', '', '{}');
    },
  };

  Object.assign(page, methods);
  return page;
}
