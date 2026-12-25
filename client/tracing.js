import path from 'node:path';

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

/**
 * Playwright-compatible tracing client backed by a bound driver request function.
 */
export class Tracing {
  #request;

  constructor(request) {
    if (typeof request !== 'function')
      throw new TypeError('Expected request function');
    this.#request = request;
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
    const payload = {
      ...(options.name !== undefined ? { name: options.name } : {}),
      ...(options.title !== undefined ? { title: options.title } : {}),
      screenshots: Boolean(options.screenshots),
      ...normalizedSnapshots,
      sources: Boolean(options.sources),
      live: Boolean(options.live),
    };
    await this.#request('trace.start', JSON.stringify(payload));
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
    await this.#request('trace.startChunk', JSON.stringify(payload));
    return makeDisposable(() => this.stopChunk());
  }

  /**
   * Stop the current trace chunk and optionally write it to `options.path`.
   */
  async stopChunk(options = {}) {
    const payload = normalizeStopOptions(options);
    await this.#request('trace.stopChunk', JSON.stringify(payload));
  }

  /**
   * Stop tracing and optionally write the active chunk to `options.path`.
   */
  async stop(options = {}) {
    const payload = normalizeStopOptions(options);
    await this.#request('trace.stop', JSON.stringify(payload));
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
  const tracing = new Tracing(request);
  context.tracing = tracing;
  return tracing;
}
