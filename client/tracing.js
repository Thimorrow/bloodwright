import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDirectory = path.dirname(fileURLToPath(import.meta.url));

// Files of the caller. Client, runtime and dependency frames are not sources.
function callerFiles() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 30;
  const stack = new Error().stack ?? '';
  Error.stackTraceLimit = limit;
  const files = [];
  for (const line of stack.split('\n').slice(1)) {
    const location = /(?:\(|at (?:async )?)((?:file:\/\/)?[^()]+?):\d+:\d+\)?$/.exec(line.trim())?.[1];
    if (!location || location.startsWith('node:')) continue;
    const file = location.startsWith('file://') ? fileURLToPath(location) : location;
    if (!path.isAbsolute(file) || path.dirname(file) === clientDirectory ||
        file.split(path.sep).includes('node_modules'))
      continue;
    files.push(file);
  }
  return files;
}

// Report filesystem failures with the codes Node and Playwright use.
function withFileCode(error) {
  const found = [['File exists', 'EEXIST'], ['Not a directory', 'ENOTDIR'], ['No such file', 'ENOENT']]
    .find(([text]) => error?.message?.includes('I/O error: ' + text));
  if (found) {
    error.message = `${found[1]}: ${error.message}`;
    error.code = found[1];
  }
  return error;
}

function assertPlainObject(value, label = 'options') {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${label} must be an object`);
}

function assertOptionalString(value, label) {
  if (value !== undefined && typeof value !== 'string')
    throw new TypeError(`${label} must be a string`);
}

function assertOptionalBoolean(value, label) {
  if (value !== undefined && typeof value !== 'boolean')
    throw new TypeError(`${label} must be a boolean`);
}

function assertOptionalInteger(value, label) {
  if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value)))
    throw new TypeError(`${label} must be a finite integer`);
}

function normalizeSnapshots(snapshots) {
  if (snapshots === undefined)
    return { snapshots: false, snapshotDom: false, snapshotAria: false, snapshotScreen: false };
  if (typeof snapshots === 'boolean')
    return { snapshots, snapshotDom: snapshots, snapshotAria: false, snapshotScreen: false };
  assertPlainObject(snapshots, 'options.snapshots');
  assertOptionalBoolean(snapshots.dom, 'options.snapshots.dom');
  assertOptionalBoolean(snapshots.aria, 'options.snapshots.aria');
  assertOptionalBoolean(snapshots.screen, 'options.snapshots.screen');
  const snapshotDom = Boolean(snapshots.dom);
  const snapshotAria = Boolean(snapshots.aria);
  const snapshotScreen = Boolean(snapshots.screen);
  return {
    snapshots: Boolean(snapshotDom || snapshotAria || snapshotScreen),
    snapshotDom,
    snapshotAria,
    snapshotScreen,
  };
}

function normalizeStopOptions(options) {
  assertPlainObject(options);
  assertOptionalString(options.path, 'options.path');
  return options.path ? { path: path.resolve(options.path) } : {};
}

function makeDisposable(disposeFn) {
  return {
    dispose: () => disposeFn(),
    [Symbol.asyncDispose]: () => disposeFn(),
    [Symbol.dispose]: () => { void disposeFn().catch(() => {}); },
  };
}

function normalizeBaseURL(raw) {
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.pathname === '/' && !parsed.search && !parsed.hash)
      return parsed.origin;
  } catch {}
  return raw;
}

// Allowlist only non-sensitive context options for trace metadata.
function sanitizeContextOptions(context) {
  if (context === null || typeof context !== 'object') return undefined;
  const out = {};
  const baseURL = normalizeBaseURL(context._baseURL);
  if (baseURL !== undefined) out.baseURL = baseURL;
  const vp = context._viewport;
  if (vp !== null && typeof vp === 'object' && !Array.isArray(vp) &&
      Number.isInteger(vp.width) && Number.isInteger(vp.height)) {
    out.viewport = { width: vp.width, height: vp.height };
  }
  if (typeof context._userAgent === 'string' && context._userAgent.length > 0)
    out.userAgent = context._userAgent;
  if (Object.keys(out).length > 0 || context._isMobile === true) {
    if (typeof context._isMobile === 'boolean')
      out.isMobile = context._isMobile;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Playwright-compatible tracing client backed by a bound driver request function.
 */
export class Tracing {
  #request;
  #sources;
  #context;

  constructor(request, context) {
    if (typeof request !== 'function')
      throw new TypeError('Expected request function');
    this.#request = request;
    this.#context = context;
  }

  /**
   * Start tracing. Disposing the returned handle stops tracing without saving it.
   */
  async start(options = {}) {
    assertPlainObject(options);
    assertOptionalString(options.name, 'options.name');
    assertOptionalString(options.title, 'options.title');
    assertOptionalBoolean(options.screenshots, 'options.screenshots');
    assertOptionalBoolean(options.sources, 'options.sources');
    assertOptionalBoolean(options.live, 'options.live');
    const normalizedSnapshots = normalizeSnapshots(options.snapshots);
    const contextOptions = sanitizeContextOptions(this.#context);
    const payload = {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
      screenshots: Boolean(options.screenshots),
      ...normalizedSnapshots,
      sources: Boolean(options.sources),
      live: Boolean(options.live),
      ...(contextOptions ? { contextOptions } : {}),
    };
    const files = options.sources ? callerFiles() : undefined;
    await this.#request('trace.start', JSON.stringify(payload));
    this.#sources = files && new Set(files);
    return makeDisposable(() => this.stop());
  }

  /**
   * Start a new trace chunk. Disposing the returned handle stops the chunk without saving it.
   */
  async startChunk(options = {}) {
    assertPlainObject(options);
    assertOptionalString(options.name, 'options.name');
    assertOptionalString(options.title, 'options.title');
    const payload = {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
    };
    const files = callerFiles();
    await this.#request('trace.startChunk', JSON.stringify(payload));
    if (this.#sources) this.#sources = new Set(files);
    return makeDisposable(() => this.stopChunk());
  }

  /**
   * Stop the current trace chunk and optionally write it to `options.path`.
   */
  async stopChunk(options = {}) {
    const payload = this.#withSources(normalizeStopOptions(options));
    await this.#request('trace.stopChunk', JSON.stringify(payload)).catch(error => { throw withFileCode(error); });
  }

  /**
   * Stop tracing and optionally write the active chunk to `options.path`.
   */
  async stop(options = {}) {
    const payload = this.#withSources(normalizeStopOptions(options));
    try {
      await this.#request('trace.stop', JSON.stringify(payload));
    } catch (error) {
      throw withFileCode(error);
    } finally {
      this.#sources = undefined;
    }
  }

  // Read the sources of an exported chunk. An unreadable file is left out.
  #withSources(payload) {
    if (!this.#sources || !payload.path)
      return payload;
    for (const file of callerFiles())
      this.#sources.add(file);
    const sources = [];
    for (const file of this.#sources) {
      try {
        sources.push({ file, content: readFileSync(file, 'utf8') });
      } catch {}
    }
    return { ...payload, sources };
  }

  /**
   * Create a named group in the trace until `groupEnd()` or disposal.
   */
  async group(name, options = {}) {
    if (typeof name !== 'string')
      throw new TypeError('group name must be a string');
    assertPlainObject(options);
    const payload = { name };
    if (options.location !== undefined) {
      assertPlainObject(options.location, 'options.location');
      if (typeof options.location.file !== 'string')
        throw new TypeError('options.location.file must be a string');
      assertOptionalInteger(options.location.line, 'options.location.line');
      assertOptionalInteger(options.location.column, 'options.location.column');
      const location = { file: options.location.file };
      if (options.location.line !== undefined)
        location.line = options.location.line;
      if (options.location.column !== undefined)
        location.column = options.location.column;
      payload.location = location;
    }
    if (this.#sources) {
      for (const file of callerFiles())
        this.#sources.add(file);
    }
    await this.#request('trace.group', JSON.stringify(payload));
    return makeDisposable(() => this.groupEnd());
  }

  /**
   * Close the last group created by `group()`.
   */
  async groupEnd() {
    await this.#request('trace.groupEnd', '{}');
  }
}

/**
 * Create a `Tracing` instance bound to `request` and attach it as `context.tracing`.
 */
export function installTracing(context, request) {
  if (context === null || typeof context !== 'object')
    throw new TypeError('Expected browser context object');
  if (typeof request !== 'function')
    throw new TypeError('Expected request function');
  const tracing = new Tracing(request, context);
  context.tracing = tracing;
  return tracing;
}
