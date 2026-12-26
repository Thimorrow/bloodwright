// Istanbul `__coverage__` collection for `tracing.start({_coverage:true})`.
// Reading a counter resets it, so each hit is reported once. The page reports
// after each command and keeps unread counters in localStorage when it unloads.
import { randomUUID } from 'node:crypto';

const TAKE = '__pwCoverageTake';
const PREFIX = '__pwCoverage.';
const STASH_ERROR = 'Failed to stash the coverage';

// Runs in the page. It must not reference anything outside its own body.
function collector(takeName, sessionId, prefix, stashError) {
  if (window[takeName]) return;
  const reported = new Set();
  const errorKey = prefix + 'error.' + sessionId;
  const counts = counters => {
    let result;
    for (const key of Object.keys(counters || {})) {
      const value = counters[key];
      if (Array.isArray(value) ? !value.some(Boolean) : !value) continue;
      (result ||= Object.create(null))[key] = Array.isArray(value) ? value.slice() : value;
      if (Array.isArray(value)) value.fill(0);
      else counters[key] = 0;
    }
    return result;
  };
  const current = () => {
    const delta = Object.create(null);
    let found = false;
    for (const [file, data] of Object.entries(window.__coverage__ || {})) {
      const s = counts(data.s), f = counts(data.f), b = counts(data.b);
      const first = !reported.has(file);
      if (!first && !s && !f && !b) continue;
      const entry = delta[file] = {path:data.path, s:s || {}, f:f || {}, b:b || {}};
      // Maps are sent once. Never hit files are still listed.
      if (first) {
        Object.assign(entry, {statementMap:data.statementMap, fnMap:data.fnMap, branchMap:data.branchMap});
        reported.add(file);
      }
      found = true;
    }
    return found ? delta : undefined;
  };
  const stash = () => {
    const data = current();
    if (!data) return;
    // Several documents can read one stash. The id discards the copies.
    const id = Math.random().toString(36).slice(2);
    try { localStorage.setItem(prefix + sessionId + '.' + id, JSON.stringify({id, data})); }
    catch (error) { try { localStorage.setItem(errorKey, String(error)); } catch {} }
  };
  const stashes = () => {
    const result = [];
    let storage;
    try { storage = window.localStorage; } catch { return result; }
    if (!storage) return result;
    const error = storage.getItem(errorKey);
    if (error) {
      storage.removeItem(errorKey);
      throw new Error(stashError + ': ' + error);
    }
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith(prefix)) keys.push(key);
    }
    // Stashes of other sessions are stale and only removed.
    for (const key of keys) {
      if (key.startsWith(prefix + sessionId + '.')) result.push(storage.getItem(key));
      storage.removeItem(key);
    }
    return result;
  };
  const take = () => {
    const chunks = stashes();
    const data = current();
    if (data) chunks.push(JSON.stringify({data}));
    return chunks;
  };
  take.dispose = () => {
    removeEventListener('pagehide', stash);
    delete window[takeName];
  };
  window[takeName] = take;
  current(); // Hits from before the start do not count.
  reported.clear();
  addEventListener('pagehide', stash);
}

const takeExpression = `window.${TAKE} ? {origin:location.origin, chunks:window.${TAKE}()} : null`;
const disposeExpression = `window.${TAKE} && window.${TAKE}.dispose()`;

// Commands which do not run page code, or run while the page cannot answer.
const passive = new Set(['events', 'frameTree', 'page.discard', 'selectorEngines', 'setRoutes',
  'handle.dispose', 'handle.adopt', 'runBeforeUnload']);

// Uses the transport directly: the caller already owns the driver queue.
async function evaluate(send, page, frame, expression) {
  const target = {context:page._context._id, page:page._id};
  let result = await send('page.rawEvaluate', {...target, selector:frame, value:expression});
  // A dialog or a navigation can stop the page. Do not hold the queue for it.
  const deadline = Date.now() + 2000;
  while (result.startsWith('pending:')) {
    const value = result.slice('pending:'.length);
    if (Date.now() > deadline) {
      await send('page.discard', {...target, value});
      return;
    }
    result = await send('page.poll', {...target, value});
  }
  return result === '' ? undefined : JSON.parse(result);
}

async function everyFrame(send, page, expression, receive, failed) {
  for (const frame of page.frames()) {
    if (page.isClosed()) return;
    try {
      const reply = await evaluate(send, page, frame.parentFrame() ? frame._id : '', expression);
      receive?.(reply, frame);
    }
    // Evaluation fails in documents on their way out.
    catch (error) { failed?.(error); }
  }
}

class Recorder {
  files = new Map();
  stashes = new Set();
  origins = new Set();
  error;

  constructor(context, send) {
    this.context = context;
    this.send = send;
    this.session = randomUUID();
  }

  collect(page) {
    return everyFrame(this.send, page, takeExpression, (reply, frame) => {
      if (!reply) return;
      const url = URL.parse(frame.url());
      if (url && ['http:', 'https:'].includes(url.protocol) && url.origin === reply.origin)
        this.origins.add(url.origin);
      for (const json of reply.chunks) this.append(json);
    }, error => {
      const at = String(error.message).indexOf(STASH_ERROR);
      if (at >= 0) this.error ??= Error(error.message.slice(at).split('\n')[0]);
    });
  }

  append(json) {
    let data, id;
    // The page controls these values. Drop a report which cannot be read.
    try {
      ({data, id} = JSON.parse(json));
      if (id) {
        if (this.stashes.has(id)) return;
        this.stashes.add(id);
      }
      for (const [file, delta] of Object.entries(data)) this.merge(file, delta);
    } catch {}
  }

  merge(file, delta) {
    let entry = this.files.get(file);
    if (!entry) this.files.set(file, entry = {path:delta.path,
      statementMap:{}, fnMap:{}, branchMap:{}, s:Object.create(null), f:Object.create(null), b:Object.create(null)});
    // Reports carry only the hit counters. Zero fill the rest from the maps.
    if (delta.statementMap && !Object.keys(entry.statementMap).length) {
      entry.statementMap = delta.statementMap;
      entry.fnMap = delta.fnMap || {};
      entry.branchMap = delta.branchMap || {};
      for (const key of Object.keys(entry.statementMap)) entry.s[key] ||= 0;
      for (const key of Object.keys(entry.fnMap)) entry.f[key] ||= 0;
      for (const [key, branch] of Object.entries(entry.branchMap)) entry.b[key] ||= branch.locations.map(() => 0);
    }
    for (const kind of ['s', 'f'])
      for (const [key, count] of Object.entries(delta[kind])) entry[kind][key] = (entry[kind][key] || 0) + count;
    for (const [key, counts] of Object.entries(delta.b)) {
      const branches = entry.b[key] ||= [];
      counts.forEach((count, i) => branches[i] = (branches[i] || 0) + count);
    }
  }

  async install() {
    const source = `(${collector})(${[TAKE, this.session, PREFIX, STASH_ERROR].map(value => JSON.stringify(value)).join(',')})`;
    this.script = await this.context.addInitScript(source);
    await this.context._driver.run(async () => {
      for (const page of this.context._pages) await everyFrame(this.send, page, source);
    });
  }

  async uninstall() {
    if (this.context.isClosed()) return;
    await this.script?.dispose().catch(() => {});
    await this.context._driver.run(async () => {
      for (const page of this.context._pages) await everyFrame(this.send, page, disposeExpression);
    });
  }

  // An origin without a page can still hold a stash. Visit it with a temporary
  // page whose only request is answered here, so nothing reaches the network.
  async harvest() {
    if (this.context.isClosed()) return;
    const live = new Set();
    for (const page of this.context._pages)
      for (const frame of page.frames()) live.add(URL.parse(frame.url())?.origin);
    const origins = [...this.origins].filter(origin => !live.has(origin));
    if (!origins.length) return;
    const page = await this.context._driver.run(() => this.context._createPage());
    try {
      await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<!doctype html>'}));
      for (const origin of origins) {
        await page.goto(origin + '/__pw_coverage__');
        await this.context._driver.run(() => this.collect(page));
      }
    } finally { await page.close(); }
  }

  // Reads and clears everything collected since the previous chunk.
  async take() {
    await this.context._driver.run(async () => {
      for (const page of this.context._pages) await this.collect(page);
    });
    await this.harvest();
    const {error, files} = this;
    this.error = undefined;
    this.files = new Map();
    this.stashes.clear();
    if (error) throw error;
    if (!files.size) return;
    return JSON.stringify(Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b))));
  }
}

// Commands of a recorded context pull the counters of their page.
function recorders(driver) {
  if (driver._coverageRecorders) return driver._coverageRecorders;
  const active = new Map();
  const send = driver.send.bind(driver);
  driver.send = async (method, args) => {
    const recorder = args?.page ? active.get(args.context) : undefined;
    const page = recorder && driver.pages.get(args.page);
    if (!page || passive.has(method) || method.startsWith('network.')) return send(method, args);
    if (method === 'closePage') {
      await recorder.collect(page);
      return send(method, args);
    }
    let result;
    try { return result = await send(method, args); }
    finally {
      if (!result?.startsWith('pending:')) await recorder.collect(page);
    }
  };
  return driver._coverageRecorders = {active, send};
}

export function installTraceCoverage(context, request) {
  const tracing = context.tracing;
  const start = tracing.start.bind(tracing);
  const stop = tracing.stop.bind(tracing);
  const stopChunk = tracing.stopChunk.bind(tracing);
  let recorder;

  tracing.start = async (options = {}) => {
    const enabled = options?._coverage;
    if (enabled !== undefined && typeof enabled !== 'boolean') throw new TypeError('options._coverage must be a boolean');
    const handle = await start(options);
    if (enabled) {
      const {active, send} = recorders(context._driver);
      recorder = new Recorder(context, send);
      // A new id per start makes older stashes stale.
      context._guid = recorder.session;
      try {
        await recorder.install();
        active.set(context._id, recorder);
      } catch (error) {
        recorder = undefined;
        await stop().catch(() => {});
        throw error;
      }
    }
    return handle;
  };

  // A coverage failure is reported after the chunk has been torn down.
  async function finish(method, inherited, options) {
    if (!recorder || (method === 'trace.stop' && !options?.path)) return inherited(options);
    let coverage, failure;
    try { coverage = await recorder.take(); }
    catch (error) { failure = error; }
    if (failure || !options?.path) {
      await inherited({});
      if (failure && options?.path) throw failure;
      return;
    }
    const {resolve} = await import('node:path');
    await request(method, JSON.stringify({path:resolve(options.path), ...(coverage && {coverage})}));
  }

  tracing.stopChunk = (options = {}) => finish('trace.stopChunk', stopChunk, options);
  tracing.stop = async (options = {}) => {
    try { await finish('trace.stop', stop, options); }
    finally {
      const last = recorder;
      recorder = undefined;
      if (last) {
        context._driver._coverageRecorders.active.delete(context._id);
        await last.uninstall();
      }
    }
  };
}
