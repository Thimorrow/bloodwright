import { mkdir, writeFile } from 'node:fs/promises';
import { ZipArchive } from './har-zip.js';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const clientDirectory = path.dirname(fileURLToPath(import.meta.url));

// Files of the caller. Client, runtime and dependency frames are not sources.
function callerFiles(group) { return traceLocations(group).map(frame => frame.file); }

export function traceLocations(group) {
  const limit = Error.stackTraceLimit;
  let stack;
  try {
    Error.stackTraceLimit = 30;
    stack = new Error().stack ?? '';
  } finally { Error.stackTraceLimit = limit; }
  if (typeof stack !== 'string') return [];
  const files = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /(?:\(|at (?:async )?)((?:file:\/\/)?[^()]+?):(\d+):(\d+)\)?$/.exec(line.trim());
    const location = match?.[1];
    if (!location || location.startsWith('node:')) continue;
    const file = location.startsWith('file://') ? fileURLToPath(location) : location;
    if (!path.isAbsolute(file) || path.dirname(file) === clientDirectory ||
        file.split(path.sep).includes('node_modules'))
      continue;
    if (group && !group.location) group.location = {file,line:Number(match[2]),column:Number(match[3])};
    const name = /^at (?:async )?(.+) \(/.exec(line.trim())?.[1] ?? '';
    files.push({file, line:Number(match[2]), column:Number(match[3]), function:name.replace(/ \[as [^\]]+\]$/, '')});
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
  #name;
  #context;
  #exclusive = false;

  #artifact;
  _artifactReady(artifact) {
    if (process.env.DEBUG?.split(',').includes('pw:channel')) console.error('pw:channel', JSON.stringify(artifact));
    this.#artifact = artifact.initializer;
  }
  #temporary;
  #directory;
  #frames = new Map();
  #watchPage = page => {
    const frame = page.mainFrame();
    if (this.#frames.has(frame)) return;
    const listener = event => {
      if (event !== 'load' || !this._recording) return;
      this.#request('trace.load', JSON.stringify({page:page._id})).catch(error => {
        if (!page.isClosed()) page._eventFailure = error;
      });
    };
    frame.on('addlifecycle', listener);
    this.#frames.set(frame, listener);
  };
  _recording = false;
  // Stays true between chunks, when nothing is being recorded.
  get _started() { return this.#directory !== undefined; }

  #output(payload) {
    const name = payload.name || randomUUID();
    if (name === '.' || name === '..' || /[\\/\0]/.test(name)) throw TypeError('Expected a trace file name');
    if (this.#directory) payload.outputBase = path.join(this.#directory, name);
  }

  _dispose() {
    this.#name = undefined;
    this._recording = false;
    this._snapshots = false;
    for (const [frame, listener] of this.#frames) frame.off('addlifecycle', listener);
    this.#frames.clear();
    this.#context?.off?.('page', this.#watchPage);
    this.#sources = undefined;
    if (this.#temporary) rmSync(this.#temporary, {recursive:true, force:true});
    this.#directory = this.#temporary = this._stacksId = undefined;
  }

  _event(page, method, value = '') {
    if (!this._recording) return;
    const driver = this.#context._driver;
    return driver.detached(() => driver.send('trace.instant', {
      context:this.#context._id, page:page._id, selector:method, value,
    })).catch(error => { if (!page.isClosed()) page._eventFailure = error; });
  }

  _wait(page, method, value, pending) {
    const invoke = typeof pending === "function" ? pending : () => pending;
    if (!this._recording) return invoke();
    const driver = this.#context._driver;
    const target = {context:this.#context._id, page:page._id};
    const report = error => { if (!page.isClosed()) page._eventFailure = error; };
    const started = driver.detached(() => driver.send('trace.begin', {...target, selector:method, value})).catch(report);
    // Install the listener synchronously, before any response can arrive.
    const result = invoke();
    const finish = async error => {
      const selector = await started;
      if (this._recording && selector)
        await driver.detached(() => driver.send('trace.end', {...target, selector, value:error?.message ?? ''}));
    };
    // A dialog must reach its handler even if the native command is still
    // waiting for that handler to reply on the same pipe.
    return Promise.resolve(result).then(value => { finish().catch(report); return value; },
      error => { finish(error).catch(report); throw error; });
  }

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
      ...(this.#context?._browser?.options?.sdkLanguage && {sdkLanguage:this.#context._browser.options.sdkLanguage}),
      ...normalizedSnapshots,
      sources: Boolean(options.sources),
      live: Boolean(options.live),
      ...(contextOptions ? { contextOptions } : {}),
    };
    const files = options.sources ? callerFiles() : undefined;
    const fresh = this.#context?._driver && !this.#directory;
    try {
      if (fresh) {
        this.#directory = this.#context._browser?._tracesDir ??
          (options.name || options.live ? this.#context._tracesDir : undefined) ??
          (this.#temporary = mkdtempSync(path.join(tmpdir(), 'blood-traces-')));
        mkdirSync(this.#directory, {recursive:true});
      }
      this.#output(payload);
      const shared = this.#context?._browser?._shared;
      const begin = () => this.#request('trace.start', JSON.stringify(payload));
      if (shared && !this.#exclusive) {
        await shared.exclusively('tracing', this.#context, 'Tracing has been already started', begin);
        this.#exclusive = true;
      } else await begin();
    } catch (error) {
      if (fresh) this._dispose();
      throw error;
    }
    this.#name = payload.name ?? this.#name;
    if (payload.outputBase) this._stacksId = payload.outputBase + '.stacks';
    this._recording = true;
    this._snapshots = normalizedSnapshots.snapshotDom;
    if (this._snapshots && this.#context?.pages) {
      this.#context.on('page', this.#watchPage);
      for (const page of this.#context.pages()) this.#watchPage(page);
    }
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
    this.#output(payload);
    await this.#request('trace.startChunk', JSON.stringify(payload));
    this.#name = payload.name ?? this.#name;
    if (payload.outputBase) this._stacksId = payload.outputBase + '.stacks';
    this._recording = true;
    if (this.#sources) this.#sources = new Set(files);
    return makeDisposable(() => this.stopChunk());
  }

  async #saveNamedTrace(file) {
    const dir = this.#context?._tracesDir;
    if (!dir || !file || !this.#name) return;
    if (!/^[\w.-]+$/.test(this.#name)) throw Error('Invalid trace name');
    const zip = await ZipArchive.open(file);
    await mkdir(dir, {recursive:true});
    for (const ext of ['trace', 'network']) {
      const data = await zip.read('trace.' + ext, 1 << 30);
      await writeFile(path.join(dir, this.#name + '.' + ext), data, {mode:0o600});
    }
  }

  /**
   * Stop the current trace chunk and optionally write it to `options.path`.
   */
  async stopChunk(options = {}, coverage) {
    const payload = this.#withSources(normalizeStopOptions(options));
    if (coverage) payload.coverage = coverage;
    try { await this.#request('trace.stopChunk', JSON.stringify(payload)); }
    catch (error) { throw withFileCode(error); }
    finally { this._recording = false; }
    await this.#saveNamedTrace(payload.path);
  }

  /**
   * Stop tracing and optionally write the active chunk to `options.path`.
   */
  async stop(options = {}, coverage) {
    const payload = this.#withSources(normalizeStopOptions(options));
    if (coverage) payload.coverage = coverage;
    try {
      this.#artifact = undefined;
      await this.#request('trace.stop', JSON.stringify(payload));
      if (this.#artifact && this.#artifact.path !== payload.path) throw Error('Unexpected trace artifact path');
      await this.#saveNamedTrace(payload.path);
    } catch (error) {
      throw withFileCode(error);
    } finally {
      this._dispose();
      if (this.#exclusive) {
        this.#exclusive = false;
        await this.#context._browser._shared.release('tracing', this.#context);
      }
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
      for (const file of callerFiles(payload))
        this.#sources.add(file);
      if (payload.location) this.#sources.add(payload.location.file);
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
