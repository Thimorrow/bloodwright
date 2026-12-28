import { JSHandle, encodeFunctionOrExpression, remoteValue, parseResult, serializeArgument, toThrownError } from './handles.js';
import { Request, Response } from './network.js';

const closedMessage = 'Target page, context or browser has been closed';

function combinedHeaders(entries) {
  const result = new Map();
  for (const {name, value} of entries) {
    const key = name.toLowerCase();
    const sep = key === 'set-cookie' ? '\n' : key === 'cookie' ? '; ' : ', ';
    result.set(key, result.has(key) ? result.get(key) + sep + value : value);
  }
  return Object.fromEntries(result);
}

function headerFields(headers) {
  if (Array.isArray(headers)) return headers;
  return Object.entries(headers || {}).flatMap(([name, value]) =>
    String(value).split('\n').map(v => ({name, value: v})));
}

function previewRemote(obj) {
  if (!obj.objectId) return String(remoteValue(obj));
  const props = obj.preview?.properties;
  if (obj.description === 'Object' && props)
    return '{' + props.map(p => p.name + ': ' + p.value).join(', ') + '}';
  if (obj.subtype === 'array' && props) {
    const tokens = [];
    let index = 0;
    for (const p of props.filter(p => /^\d+$/.test(p.name)).sort((a, b) => a.name - b.name)) {
      const gap = p.name - index;
      if (gap > 0) tokens.push(gap === 1 ? 'empty' : 'empty x ' + gap);
      tokens.push(String(p.value));
      index = Number(p.name) + 1;
    }
    return '[' + tokens.join(', ') + ']';
  }
  return obj.description ?? 'JSHandle@' + (obj.subtype || obj.type);
}

class ServiceWorkerConsoleMessage {
  #args;
  constructor(worker, {type, args = [], text, location, time, stackTrace}) {
    this._worker = worker;
    this._type = type === 'warn' ? 'warning' : type;
    this._remote = args.map(remote => ({remote, preview: previewRemote(remote)}));
    this._text = args.length ? this._remote.map(a => a.preview).join(' ') : text || '';
    this._time = time ?? Date.now();
    const frame = location ?? stackTrace?.callFrames?.[0];
    const {url = '', lineNumber = 0, columnNumber = 0} = frame || {};
    this._location = {url, line: lineNumber, column: columnNumber, lineNumber, columnNumber};
  }
  page() { return null; }
  worker() { return this._worker; }
  type() { return this._type; }
  text() { return this._text; }
  args() {
    return this.#args ??= this._remote.map(a => this._worker._remoteHandle(a.remote, a.preview));
  }
  location() { return {...this._location}; }
  timestamp() { return this._time; }
}

export class ServiceWorker {
  #id;
  #url;
  #context;
  #request;
  #closed = false;
  #starting;
  #ready;
  #nextRemote = 0;
  #remotes = new Map();

  constructor(context, request, {id, url}, installEvents, onListen) {
    this.#id = id;
    this.#url = url;
    this.#context = context;
    this.#request = request;
    installEvents(this, () => onListen?.());
    const waitForEvent = this.waitForEvent;
    this.waitForEvent = (name, options) => this.#closed
      ? Promise.reject(Error(closedMessage))
      : waitForEvent(name, options);
  }

  get _id() { return this.#id; }
  get _timeout() { return this.#context._timeout; }
  context() { return this.#context; }
  url() { return this.#url; }

  #isClosed() { return this.#closed || this.#context.isClosed(); }

  async #send(method, value) {
    if (this.#isClosed()) throw Error(closedMessage);
    try {
      return JSON.parse(await this.#request(method, this.#id, value));
    } catch (error) {
      if (this.#isClosed()) throw Error(closedMessage);
      throw error;
    }
  }

  async #ticket(method, value) {
    for (;;) {
      const {id, needsInit} = await this.#send(method, value);
      if (needsInit && method === 'sw.evaluate') {
        this.#remotes.clear();
        this.#ready = this.#ticket('sw.init', '').then(ticket => this.#finish(ticket));
        await this.#ready;
      }
      if (id !== undefined) return JSON.stringify({id});
    }
  }

  async #finish(ticket) {
    for (;;) {
      const result = await this.#send('sw.poll', ticket);
      if (result.pending) continue;
      if (result.ok === undefined && typeof result.error === 'string') throw Error(result.error);
      if (!result.ok) throw toThrownError(result.error);
      return result;
    }
  }

  async #start(op, payload, objectId) {
    if (this.#starting) await this.#starting;
    this.#ready ??= this.#ticket('sw.init', '').then(ticket => this.#finish(ticket));
    await this.#ready;
    return this.#ticket('sw.evaluate', JSON.stringify({op, payload, objectId}));
  }

  async #invoke(op, payload, objectId) {
    const submission = this.#start(op, payload, objectId);
    this.#starting = submission.catch(() => {});
    return this.#finish(await submission);
  }

  #handleRequest = async (op, _selector, payload) => {
    if (this.#isClosed()) throw Error(closedMessage);
    for (const [, id] of payload.matchAll(/"(?:id|h)":"(c:\d+:)"/g)) {
      const remote = this.#remotes.get(id);
      if (remote) {
        await this.#invoke('handle.adopt', JSON.stringify({id, wire: remote.wire}), remote.objectId);
        this.#remotes.delete(id);
      }
    }
    return JSON.stringify(await this.#invoke(op, payload));
  };

  _remoteHandle(remote, preview) {
    const id = 'c:' + ++this.#nextRemote + ':';
    this.#remotes.set(id, remote.objectId
      ? {objectId: remote.objectId}
      : {wire: serializeArgument(remoteValue(remote), this)});
    return new JSHandle(this, this.#handleRequest, {id, preview});
  }

  async #evaluate(fn, arg, handle) {
    if (this.#isClosed()) throw Error(closedMessage);
    const payload = encodeFunctionOrExpression(fn, true);
    if (arg !== undefined) payload.arg = serializeArgument(arg, this);
    const op = handle ? 'handle.evaluateHandle' : 'handle.evaluate';
    const result = JSON.parse(await this.#handleRequest(op, '', JSON.stringify(payload)));
    return handle ? new JSHandle(this, this.#handleRequest, result.handle) : parseResult(result.value);
  }

  async evaluate(fn, arg) {
    if (arguments.length > 2) throw Error('Too many arguments. Wrap arguments in an object.');
    return this.#evaluate(fn, arg, false);
  }

  async evaluateHandle(fn, arg) {
    if (arguments.length > 2) throw Error('Too many arguments. Wrap arguments in an object.');
    return this.#evaluate(fn, arg, true);
  }

  isClosed() { return this.#isClosed(); }

  _close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#remotes.clear();
    this._emit('close', this);
  }
}

function makeSwRequestOwner(context, serviceWorker, request, onListen) {
  return {
    _context: context,
    _driver: context._driver,
    _generation: 0,
    _opener: null,
    _networkFrames: new Map(),
    _networkWaits: 0,
    _listen: () => onListen?.(),
    _serviceWorker: serviceWorker,
    _bodyCommand: (id, requestId) => request('sw.body', id, requestId),
  };
}

function attachServiceWorkerProps(req, serviceWorker) {
  req._serviceWorker = serviceWorker;
  req.serviceWorker = () => serviceWorker;
  req.frame = () => { throw Error('Service Worker requests do not have an associated frame.'); };
}

function attachResponseProps(res) {
  res.fromServiceWorker = () => false;
}

function makeSwResponse(request, data, read) {
  const res = new Response(request, data, read);
  attachResponseProps(res);
  return res;
}

export function installServiceWorkers(context, request, installEvents, {
  env = process.env,
  onListen = () => {},
} = {}) {
  const workers = new Map();
  const networkStates = new Map();
  let tracking = false;
  let pumping = false;

  const isNetworkDisabled = () => Boolean(env.PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK);
  const listen = () => {
    if (!pumping && needsPump()) queueMicrotask(pump);
  };
  const ensureListen = () => {
    onListen();
    listen();
  };
  const needsPump = () => context._driver.engine === 'chromium' && !context.isClosed() && context.pages().length === 0 &&
    (tracking || workers.size > 0 || context.listenerCount('serviceworker') > 0 || context.listenerCount('console') > 0);
  async function pump() {
    if (pumping || context._driver.pushEvents || !needsPump()) return;
    pumping = true;
    try {
      while (needsPump()) {
        const pending = await context._driver.backgroundEvents(() => request('sw.events', '', ''));
        if (pending !== 'more' && needsPump()) await new Promise(resolve => setTimeout(resolve, 12).unref());
      }
    } catch {
      // Context teardown races with idle pumps.
    } finally {
      pumping = false;
    }
  }

  function networkFor(sw) {
    let state = networkStates.get(sw._id);
    if (state) return state;
    const owner = makeSwRequestOwner(context, sw, request, ensureListen);
    const active = new Map();
    const redirects = new Map();
    const paused = new Map();
    const packets = new Map();

    function track(id, req, name, data) {
      let entry = packets.get(id);
      if (!entry) {
        if (packets.size >= 200) packets.delete(packets.keys().next().value);
        packets.set(id, entry = {requests: [], requestheaders: [], responseheaders: []});
      }
      if (req) entry.requests.push(req);
      else entry[name].push(headerFields(data.headers));
      const i = req ? entry.requests.length - 1 : entry[name].length - 1;
      const item = entry.requests[i];
      if (!item) return;
      if (entry.requestheaders[i]) {
        item._requestFields = entry.requestheaders[i];
        if (item._response) item._headersReady.finish(item._requestFields);
      }
      if (entry.responseheaders[i]) item._responseFields = entry.responseheaders[i];
    }

    async function readBody(req) {
      const result = await request('sw.body', sw._id, req._id);
      return Buffer.from(result.slice(1), result[0] === 'b' ? 'base64' : 'utf8');
    }

    function respond(req, data) {
      if (req._response) return;
      const response = makeSwResponse(req, data, readBody);
      req._response = response;
      const raw = response._data.requestHeaders;
      if (req._requestFields) req._headersReady.finish(req._requestFields);
      else if (raw && Object.keys(raw).length) {
        if (!Object.keys(raw).some(k => k.toLowerCase() === 'host')) raw.Host = new URL(req.url()).host;
        req._headersReady.finish(headerFields(raw));
      } else if (!data.hasExtraInfo) req._headersReady.finish(req._fields);
      req._responseReady.finish(response);
      context._emit('response', response);
    }

    function complete(req, data, errorText) {
      active.delete(req._id);
      req._end = data;
      req._responseReady.finish(null);
      req._headersReady.finish(req._fields);
      if (errorText) req._failure = {errorText};
      req._complete.finish(errorText ? Error('Response body unavailable: ' + errorText) : null);
      if (req._response?.status() >= 300 && req._response.status() < 400 && req._response.headers().location) {
        if (redirects.size >= 100) redirects.delete(redirects.keys().next().value);
        redirects.set(req._id, req);
      }
      if (!redirects.has(req._id)) packets.delete(req._id);
      context._emit(errorText ? 'requestfailed' : 'requestfinished', req);
    }

    function routeRequest(event) {
      if (isNetworkDisabled()) return null;
      const id = event.networkId;
      let req = active.get(id);
      let isNew = false;
      if (!req || (event.redirect && req._routeHeaders)) {
        req = new Request(owner, {...event, requestId: id}, event.resource, false, event.redirect ? req ?? redirects.get(id) : null);
        attachServiceWorkerProps(req, sw);
        isNew = true;
        if (event.resource !== 'preflight') {
          if (paused.size >= 200) paused.delete(paused.keys().next().value);
          paused.set(id, req);
        }
      }
      const raw = headerFields(event.request?.headers);
      req._routeHeaders = req._fields = raw;
      req._headersReady.finish(raw);
      if (isNew && event.resource !== 'preflight' && !/^(data|about):/.test(req.url())) {
        req._emitted = true;
        context._emit('request', req);
      }
      return req;
    }

    function handleNetwork({name, data, resource}) {
      if (isNetworkDisabled()) return;
      const id = data.requestId;
      if (name === 'requestheaders' || name === 'responseheaders') return track(id, null, name, data);
      let req = active.get(id);
      if (name === 'request') {
        const info = data.request || data;
        if (/^(data|about):/.test(info.url) || resource === 'websocket' || resource === 'preflight') return;
        if (data.redirectResponse && req) {
          respond(req, {response: data.redirectResponse});
          complete(req, data);
        }
        const prevId = data.redirectedFrom || (data.redirectResponse && id);
        req = paused.get(id) ?? new Request(owner, data, resource, false, redirects.get(prevId));
        if (!paused.delete(id)) attachServiceWorkerProps(req, sw);
        else {
          req._resource = resource;
          req._fields = headerFields(info.headers);
        }
        redirects.delete(prevId);
        active.set(id, req);
        track(id, req);
        if (!req._emitted) {
          req._emitted = true;
          context._emit('request', req);
        }
      } else if (req) {
        if (name === 'response') respond(req, data);
        if (name === 'requestfinished') complete(req, data);
        if (name === 'requestfailed') complete(req, data, data.blockedReason || data.errorText || data.errorCode || 'Request failed');
      } else if ((name === 'requestfinished' || name === 'requestfailed') && !redirects.has(id)) {
        packets.delete(id);
        paused.delete(id);
      }
    }

    function closeNetwork() {
      const closed = Error(closedMessage);
      for (const req of active.values()) {
        req._responseReady.finish(closed);
        req._headersReady.finish(closed);
        req._complete.finish(closed);
      }
      packets.clear();
      active.clear();
      redirects.clear();
      paused.clear();
    }

    state = {routeRequest, handleNetwork, closeNetwork};
    networkStates.set(sw._id, state);
    return state;
  }

  function swMatchesPage(sw, page) {
    try {
      const swUrl = new URL(sw.url());
      const pageUrl = new URL(page.url());
      if (swUrl.origin !== pageUrl.origin) return false;
      const scope = swUrl.pathname.slice(0, swUrl.pathname.lastIndexOf('/') + 1);
      return pageUrl.pathname.startsWith(scope);
    } catch {
      return false;
    }
  }

  const manager = {
    listen,
    active: () => tracking || workers.size > 0,
    hasAny: () => workers.size > 0,
    get: id => workers.get(id),
    list: () => {
      if (context._driver.engine !== 'chromium' || context.isClosed()) return [];
      tracking = true;
      ensureListen();
      return [...workers.values()];
    },
    created(id, url) {
      if (workers.has(id)) return workers.get(id);
      const sw = new ServiceWorker(context, request, {id, url}, installEvents, ensureListen);
      workers.set(id, sw);
      if (isNetworkDisabled()) {
        Promise.resolve().then(() => request('sw.disableNetwork', id, '')).catch(() => {});
      }
      ensureListen();
      context._emit('serviceworker', sw);
      return sw;
    },
    removed(id) {
      const sw = workers.get(id);
      if (!workers.delete(id)) return;
      networkStates.get(id)?.closeNetwork();
      networkStates.delete(id);
      sw._close();
    },
    routeRequest(id, event) {
      const sw = workers.get(id);
      if (!sw) return null;
      return networkFor(sw).routeRequest(event);
    },
    signal(signal) {
      const {name, serviceWorker: id, data} = signal;
      if (name === 'serviceworker') return manager.created(id, data.url);
      if (name === 'serviceworkerclosed') return manager.removed(id);
      const sw = workers.get(id);
      if (!sw) return;
      if (name === 'console') {
        if (env.PLAYWRIGHT_DISABLE_SERVICE_WORKER_CONSOLE) return;
        const message = new ServiceWorkerConsoleMessage(sw, data);
        sw._emit('console', message);
        context._emit('console', message);
        for (const page of context.pages()) {
          if (swMatchesPage(sw, page)) page._emit('console', message);
        }
        return;
      }
      if (name.startsWith('request') || name.startsWith('response')) {
        if (isNetworkDisabled()) return;
        networkFor(sw).handleNetwork(signal);
      }
    },
    close() {
      const closing = [...workers.values()];
      workers.clear();
      for (const state of networkStates.values()) state.closeNetwork();
      networkStates.clear();
      for (const sw of closing) sw._close();
    },
  };

  context.serviceWorkers = () => manager.list();
  return manager;
}

export { ServiceWorkerConsoleMessage, combinedHeaders, headerFields, previewRemote };
