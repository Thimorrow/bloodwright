import { types } from 'node:util';
import { validateHeaderName, validateHeaderValue } from 'node:http';

export function headerList(headers, omitUndefined = false) {
  const result = [];
  for (const [name,value] of Object.entries(headers)) {
    if (omitUndefined && value === undefined) continue;
    if (typeof value !== 'string')
      throw TypeError('Expected value of header "' + name + '" to be String, but "' + typeof value + '" is found.');
    validateHeaderName(name);
    validateHeaderValue(name,value);
    result.push({name,value});
  }
  return result;
}

export function isURLPattern(pattern) {
  return typeof URLPattern !== 'undefined' && pattern instanceof URLPattern;
}

// Leave malformed URLs to the navigation or assertion that uses them.
export function resolveURL(url, base) {
  if (!base) return url;
  try { return new URL(url, base).href; }
  catch { return url; }
}

// Compile once at registration so invalid patterns cannot leave a browser
// request paused. Only unescaped braces and commas introduce alternatives.
export function compileURLGlob(pattern, base) {
  if (!pattern) return /.*/;
  const invalid = detail => { throw Error('Invalid glob pattern ' + JSON.stringify(pattern) + ': ' + detail); };
  let glob = pattern;
  if (base && !pattern.startsWith('*')) {
    // URL resolves the path but would encode braces and consume backslashes.
    const tokens = [];
    let marker = 'pwglob';
    const input = (base + pattern).toLowerCase();
    while (input.includes(marker)) marker += 'x';
    const path = pattern.replace(/\\.|[{}]/g, token => marker + tokens.push(token) + 'end');
    glob = new URL(path,base).href.replace(new RegExp(marker + '([0-9]+)end','g'), (token,i) => tokens[i-1] ?? token);
  }
  let source = '^', group = false;
  const chars = [...glob];
  for (let i = 0; i < chars.length; ++i) {
    const c = chars[i];
    if (c === '*') {
      if (chars[i+1] !== '*') { source += '[^/]*'; continue; }
      const afterSlash = chars[i-1] === '/';
      while (chars[i+1] === '*') ++i;
      if (afterSlash && chars[i+1] === '/') { source += '(?:.+/)?'; ++i; }
      else source += '.*';
    } else if (c === '{') {
      if (group) invalid("nested '{' is not supported");
      group = true;
      source += '(?:';
    } else if (c === '}') {
      if (!group) invalid("unmatched '}'");
      group = false;
      source += ')';
    } else if (c === ',' && group) source += '|';
    else {
      const literal = c === '\\' && i+1 < chars.length ? chars[++i] : c;
      const quoted = RegExp.escape(literal);
      source += /[ "<>\u0080-\u{10ffff}]/u.test(literal) && literal.isWellFormed()
        ? '(?:' + quoted + '|' + encodeURIComponent(literal) + ')' : quoted;
    }
  }
  if (group) invalid("unmatched '{'");
  return new RegExp(source + '$');
}

export function matchesURL(pattern, url, base) {
  if (isURLPattern(pattern)) return pattern.test(url);
  if (typeof pattern === 'function') return pattern(new URL(url));
  if (types.isRegExp(pattern))
    return (pattern.global || pattern.sticky ? new RegExp(pattern) : pattern).test(url);
  if (!pattern || pattern === '**') return true;
  return compileURLGlob(pattern, base).test(url);
}

// Preserve duplicate fields and original spelling for headersArray(). In
// particular, joining Set-Cookie with commas would break Expires attributes.
function fields(headers, webkit = false) {
  if (Array.isArray(headers)) return headers;
  return Object.entries(headers || {}).flatMap(([name,value]) => {
    const key = name.toLowerCase();
    const separator = !webkit ? '\n' : key === 'set-cookie'
      ? /playwright-set-cookie-separator|\n|,\s*(?=[^\s;,=]+=)/
      : ['date','expires','last-modified','content-type','location'].includes(key) ? '\n' : /,\s*|\n/;
    return value.split(separator).map(value => ({name,value}));
  });
}

function combined(entries) {
  const result = new Map();
  for (const {name,value} of entries) {
    const key = name.toLowerCase();
    const sep = key === 'set-cookie' ? '\n' : key === 'cookie' ? '; ' : ', ';
    result.set(key, result.has(key) ? result.get(key) + sep + value : value);
  }
  return Object.fromEntries(result);
}

// The public recent-request list is independent of the test-only quota
// for remote operations. Evicting a list item normally leaves handles valid.
let maxDispatchers;
export function setMaxDispatchersForTest(limit) {
  if (limit != null && (!Number.isSafeInteger(limit) || limit < 1)) throw RangeError('Invalid dispatcher limit');
  maxDispatchers = limit;
}

class HeadersView {
  headers() { return combined(this._fields); }
  async allHeaders() { return combined(await this._raw()); }
  async headerValue(name) { return (await this.allHeaders())[name.toLowerCase()] ?? null; }
  async headersArray() { return (await this._raw()).map(h => ({...h})); }
}

// Keep the driver draining the pipe while waiting for the browser to finish a
// response, even if the last waitForEvent listener has already been removed.
function deferred(page, rejectErrors = false) {
  const {promise,resolve} = Promise.withResolvers();
  let active = false, done = false;
  return {
    wait() {
      if (!active && !done) {
        active = true;
        page._networkWaits++;
        page._listen();
      }
      // Resolve internally so requests without a waiter never generate
      // unhandled rejections during page teardown.
      if (!rejectErrors) return promise;
      return promise.then(value => {
        if (value instanceof Error) throw value;
        return value;
      });
    },
    finish(value) {
      if (done) return;
      done = true;
      if (active) page._networkWaits--;
      resolve(value);
    },
  };
}

function postBytes(engine, request) {
  if (request.postDataEntries?.length)
    return Buffer.concat(request.postDataEntries.map(part => Buffer.from(part.bytes || '', 'base64')));
  if (request.postData == null) return null;
  return Buffer.from(request.postData,engine === 'chromium' ? 'utf8' : 'base64');
}

// Keep protocol time origins separate. Chromium and WebKit finish events
// carry monotonic seconds, Firefox uses wall-clock microseconds.
function startTiming(request, event) {
  request._timestamp = event.timestamp;
  request._timing = {
    startTime:(event.wallTime ?? event.walltime ?? 0) * 1000,
    domainLookupStart:-1, domainLookupEnd:-1, connectStart:-1, secureConnectionStart:-1,
    connectEnd:-1, requestStart:-1, responseStart:-1, responseEnd:-1,
  };
}

function responseTiming(request, response) {
  const values = response.timing;
  if (!values) return;
  const engine = request._page._driver.engine;
  const timing = request._timing;
  if (engine === 'chromium') {
    if (Number.isFinite(values.requestTime) && Number.isFinite(request._timestamp))
      timing.startTime += (values.requestTime - request._timestamp) * 1000;
    Object.assign(timing, {
      domainLookupStart:values.dnsStart ?? -1, domainLookupEnd:values.dnsEnd ?? -1,
      connectStart:values.connectStart ?? -1, secureConnectionStart:values.sslStart ?? -1,
      connectEnd:values.connectEnd ?? -1, requestStart:values.sendStart ?? -1,
      responseStart:values.receiveHeadersEnd ?? -1,
    });
    return;
  }
  if (engine === 'firefox') timing.startTime = values.startTime / 1000;
  for (const key of ['domainLookupStart','domainLookupEnd','connectStart','secureConnectionStart',
    'connectEnd','requestStart','responseStart']) {
    const t = values[key];
    if (t > 0) timing[key] = engine === 'firefox' ? (t - values.startTime) / 1000 : Math.trunc(t * 1000) / 1000;
  }
}

function finishTiming(request, event) {
  const timing = request._timing;
  const end = event.responseEndTime ? event.responseEndTime / 1000 - timing.startTime :
    (event.timestamp - request._timestamp) * 1000;
  timing.responseEnd = Number.isFinite(end) ? Math.max(timing.responseStart, end) : timing.responseStart;
  // A memory cache hit has no HTTP request or first-byte phase.
  if (request._response?._data.source === 'memory-cache' && timing.responseStart === -1)
    timing.responseStart = timing.responseEnd;
  if (timing.requestStart === -1) timing.requestStart = timing.responseEnd;
}

export class Request extends HeadersView {
  constructor(page, data, resource, main, previous) {
    super();
    const request = data.request || data;
    this._page = page;
    this._id = data.requestId;
    this._main = main;
    this._frameId = data.frameId;
    this._loader = data.loaderId ?? data.navigationId;
    this._generation = page._generation;
    this._url = request.url.split('#')[0];
    this._method = request.method;
    this._resource = resource;
    startTiming(this, data);
    this._navigation = !!data.navigationId || resource === 'document';
    this._fields = fields(request.headers);
    this._post = postBytes(page._driver.engine,request);
    this._previous = previous ?? null;
    if (previous) previous._next = this;
    this._headersReady = deferred(page, true);
    this._responseReady = deferred(page, true);
    this._complete = deferred(page);
    if (page._driver.engine === 'firefox') this._headersReady.finish(this._fields);
  }
  url() { return this._url; }
  resourceType() { return this._resource; }
  timing() { return {...this._timing}; }
  method() { return this._method; }
  isNavigationRequest() { return this._navigation; }
  serviceWorker() { return null; }
  redirectedFrom() { return this._previous; }
  redirectedTo() { return this._next ?? null; }
  failure() { return this._failure ?? null; }
  existingResponse() { return this._response ?? null; }
  response() { return this._responseReady.wait(); }
  frame() {
    if (this._main && !this._page._opener) return this._page.mainFrame();
    if (this._main && this._page._opener && !this._initialPopup) return this._page.mainFrame();
    const frame = this._page._networkFrames.get(this._frameId);
    if (frame) return frame;
    throw Error('Frame for this navigation request is not available');
  }
  postData() { return this._post?.toString() ?? null; }
  postDataBuffer() { return this._post ? Buffer.from(this._post) : null; }
  postDataJSON() {
    const data = this.postData();
    if (!data) return null;
    if (this.headers()['content-type']?.startsWith('application/x-www-form-urlencoded'))
      return Object.fromEntries(new URLSearchParams(data));
    try { return JSON.parse(data); }
    catch { throw Error('POST data is not a valid JSON object: ' + data); }
  }
  _raw() { return this._overrides ?? this._headersReady.wait(); }
  async sizes() {
    const response = await this.response();
    if (!response) throw Error('Unable to fetch sizes for failed request');
    await response.finished();
    const metrics = this._end.metrics || {};
    const headerSize = (line, headers) => Buffer.byteLength(line + '\r\n' + headers.map(h=>h.name+': '+h.value+'\r\n').join('') + '\r\n');
    const url = new URL(this.url());
    const protocol = await response.httpVersion();
    const cdpHeaderSize = response._data.encodedDataLength;
    const cdpBodySize = cdpHeaderSize > 0 && this._end.encodedDataLength >= cdpHeaderSize ?
      this._end.encodedDataLength - cdpHeaderSize : this._end.encodedBodyLength;
    return {
      requestBodySize:this._post?.length ?? 0,
      requestHeadersSize:metrics.requestHeaderBytesSent || headerSize(this.method()+' '+url.pathname+url.search+' '+protocol,await this._raw()),
      responseBodySize:cdpBodySize ?? this._end.encodedBodySize ?? metrics.responseBodyBytesReceived ?? Number(response.headers()['content-length'] || 0),
      responseHeadersSize:metrics.responseHeaderBytesReceived || headerSize(protocol+' '+response.status()+' '+response.statusText(),await response._raw()),
    };
  }
}

export class Response extends HeadersView {
  constructor(request, data, read) {
    super();
    this._request = request;
    this._data = data.response || data;
    this._read = read;
    this._fields = fields(this._data.headers,request._page._driver.engine === 'webkit');
  }
  url() { return this._request.url(); }
  status() { return this._data.status; }
  statusText() { return this._data.statusText || ''; }
  ok() { return !this.status() || (this.status() >= 200 && this.status() < 300); }
  request() { return this._request; }
  frame() { return this._request.frame(); }
  fromServiceWorker() { return !!this._data.fromServiceWorker || this._data.source === 'service-worker'; }
  _raw() {
    if (this._request._collected) throw Error('The object has been collected to prevent unbounded heap growth.');
    return this._request._responseFields ?? this._fields;
  }
  async headerValues(name) { return this._raw().filter(h => h.name.toLowerCase() === name.toLowerCase()).map(h => h.value); }
  async finished() { return this._request._complete.wait(); }
  async httpVersion() {
    if (!this._data.protocol) await this.finished();
    const end = this._request._end;
    const value = this._data.protocol || end?.metrics?.protocol || end?.protocolVersion;
    return ({h2:'HTTP/2.0',h3:'HTTP/3.0'})[value] ?? value?.toUpperCase() ?? null;
  }
  async serverAddr() {
    if (this._data.remoteIPAddress) return {ipAddress:this._data.remoteIPAddress,port:this._data.remotePort};
    await this.finished();
    const addr = this._request._end.metrics?.remoteAddress;
    if (!addr) return null;
    const split = addr.lastIndexOf(':');
    const host = addr.slice(0,split);
    return {ipAddress:host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host, port:Number(addr.slice(split+1))};
  }
  async securityDetails() {
    if (this._data.securityDetails) {
      const {protocol, subjectName, issuer, validFrom, validTo} = this._data.securityDetails;
      return {protocol, subjectName, issuer, validFrom, validTo};
    }
    // WebKit splits these between the response and its final metrics.
    const certificate = this._data.security?.certificate;
    if (!certificate) return null;
    await this.finished();
    return {protocol:this._request._end?.metrics?.securityConnection?.protocol,
      subjectName:certificate.subject, validFrom:certificate.validFrom, validTo:certificate.validUntil};
  }
  async body() { return this.internalBody(); }
  async internalBody() {
    if (this.status() >= 300 && this.status() < 400) throw Error('Response body is unavailable for redirect responses');
    if (this._request._fulfilled !== undefined) return Buffer.from(this._request._fulfilled,'base64');
    const error = await this.finished();
    if (error) throw error;
    return this._body ??= this._read(this._request);
  }
  async text() { return (await this.body()).toString('utf8'); }
  async json() { return JSON.parse(await this.text()); }
}

export function installNetwork(page, command) {
  const favicons = new Set();
  const active = new Map(), redirects = new Map(), paused = new Map(), deferredSw = new Map();
  // CDP reuses an ID across redirects and extra-info can arrive before or
  // after the next request. Pair each packet in order within this chain.
  const packets = new Map();
  function track(id, request, name, data) {
    let entry = packets.get(id);
    if (!entry) {
      if (packets.size >= 200) packets.delete(packets.keys().next().value);
      packets.set(id,entry = {requests:[],requestheaders:[],responseheaders:[]});
    }
    if (request) entry.requests.push(request);
    else entry[name].push(fields(data.headers));
    const i = request ? entry.requests.length - 1 : entry[name].length - 1;
    const item = entry.requests[i];
    if (!item) return;
    // Chromium pairs raw request headers with a response in the redirect
    // chain. Before that response arrives the request can still be cancelled.
    if (entry.requestheaders[i]) {
      item._requestFields = entry.requestheaders[i];
      if (item._response) item._headersReady.finish(item._requestFields);
    }
    if (entry.responseheaders[i]) item._responseFields = entry.responseheaders[i];
  }
  const recent = [];
  const dispatchers = [];
  // Keep the full request lifecycle observable even when it no longer
  // contributes to the current document's networkidle state.
  const inflight = new Set();
  let lastActivity = performance.now();
  page._networkIdle = () => !inflight.size && performance.now() - lastActivity >= 500;
  page._resetNetworkIdle = () => {
    inflight.clear();
    lastActivity = performance.now();
  };
  function stopTracking(id) {
    if (inflight.delete(id) && !inflight.size) lastActivity = performance.now();
  }
  page._networkWaits = 0;
  page._networkFrames = new Map();
  page._framePaths = new Map();
  page._frameSignal = (name,{frameId,parentFrameId,reason}) => {
    page._framesDirty = true;
    if (name === 'framedetached') {
      if (reason === 'swap') return;
      for (const id of inflight) if (active.get(id)?._frameId === frameId) stopTracking(id);
      page._framePaths.delete(frameId);
      page._detachFrame(frameId);
    } else if (parentFrameId) {
      const parent = page._framePaths.get(parentFrameId) || [];
      const siblings = [...page._framePaths.values()].filter(path =>
        path.length === parent.length + 1 && parent.every((x,i) => path[i] === x));
      const path = [...parent,siblings.length];
      page._framePaths.set(frameId,path);
      page._attachFrame(frameId,parentFrameId,path);
    }
  };
  page._networkNavigated = data => {
    lastActivity = performance.now();
    // A WebKit process swap assigns the incoming main document a new
    // frame ID before the old target has acknowledged the commit.
    if (page._driver.engine === 'webkit' && data.frame?.id) {
      const doc = recent.findLast(r => r.isNavigationRequest() && r._frameId === data.frame.id);
      if (doc) {
        doc._main = true;
        page._documentRequest = doc;
      }
    }
    page._framePaths.clear();
    page._networkFrames.clear();
    // Some engines omit the final network event after discarding a document.
    const reason = {chromium:'net::ERR_ABORTED',firefox:'NS_BINDING_ABORTED',webkit:'cancelled'};
    for (const req of active.values()) {
      if (req === page._documentRequest || (req._loader && req._loader === (data.frame?.loaderId ?? data.navigationId))) continue;
      if (req._generation < page._generation) complete(req,{},reason[page._driver.engine]);
    }
  };
  page.requests = async () => { await page.urlAsync(); return recent.slice(); };
  const emit = (name, value) => {
    page.context()._emit(name,value);
    page._emit(name,value);
  };
  async function read(request) {
    try {
      const result = await command('network.body',request._bodySession ?? '',request._id);
      const body = Buffer.from(result.slice(1),result[0] === 'b' ? 'base64' : 'utf8');
      if (body.length || page._driver.engine !== 'chromium' || request.method() !== 'GET' || request._fulfilled ||
          !(Number(request._response.headers()['content-length']) > 0)) return body;
      const prefetch = (await request.headerValue('sec-purpose'))?.startsWith('prefetch');
      if (!prefetch && !['image','stylesheet','font','script'].includes(request.resourceType())) return body;
      const chunks = JSON.parse(await command('network.staticBody','', JSON.stringify({frameId:request._frameId,url:request.url()})));
      return Buffer.concat(chunks.map(part => Buffer.from(part.slice(1),part[0] === 'b' ? 'base64' : 'utf8')));
    } catch (error) {
      if (/resource|identifier|document|requestId|request id/i.test(error.message))
        throw Error('Response body is unavailable because the page navigated away', {cause:error});
      throw error;
    }
  }
  function respond(request,data) {
    if (request._response) return;
    const response = new Response(request,data,read);
    request._response = response;
    responseTiming(request, response._data);
    const raw = response._data.requestHeaders;
    if (request._requestFields) request._headersReady.finish(request._requestFields);
    else if (raw && Object.keys(raw).length) {
      if (!Object.keys(raw).some(k => k.toLowerCase()==='host')) raw.Host = new URL(request.url()).host;
      request._headersReady.finish(fields(raw));
    } else if (!data.hasExtraInfo) request._headersReady.finish(request._fields);
    request._responseReady.finish(response);
    emit('response',response);
  }
  function complete(request, data, errorText) {
    stopTracking(request._id);
    active.delete(request._id);
    request._end = data;
    finishTiming(request, data);
    request._responseReady.finish(null);
    request._headersReady.finish(request._fields);
    if (errorText) request._failure = {errorText};
    if (errorText && request.isNavigationRequest()) {
      const owner = request._main ? page.mainFrame() : page._networkFrames.get(request._frameId);
      if (owner?._pendingDocument === request) owner._pendingDocument = undefined;
    }
    request._complete.finish(errorText ? Error('Response body unavailable, page closed or navigated away: ' + errorText) : null);
    if (request._response?.status() >= 300 && request._response.status() < 400 && request._response.headers().location) {
      if (redirects.size >= 100) redirects.delete(redirects.keys().next().value);
      redirects.set(request._id,request);
    }
    if (!redirects.has(request._id)) packets.delete(request._id);
    const trace = page._context?.tracing;
    const response = request._response;
    if (!errorText && response && trace?._recording && trace._snapshots &&
        /^https?:/.test(request.url()) && request.resourceType() !== 'script' &&
        !/^(?:text|application)\/(?:x-)?(?:java|ecma)script(?:;|$)/i.test(response.headers()['content-type'] ?? '')) {
      // Share the response cache with user code. The native body command
      // saves the bytes while the matching request is still in the trace.
      response.internalBody().catch(() => {});
    }
    emit(errorText ? 'requestfailed' : 'requestfinished',request);
  }
  page._downloadStarted = url => {
    // WebKit can assign the document request to a provisional main frame.
    // Firefox may have already finished the request by the time the event arrives.
    const request = recent.findLast(r => r.url() === url.split('#')[0] && r.isNavigationRequest());
    if (request) request._download = true;
    return request;
  };
  page._networkClosed = () => {
    for (const req of active.values()) {
      const closed = Error('Target page, context or browser has been closed');
      req._responseReady.finish(closed);
      req._headersReady.finish(closed);
      req._complete.finish(closed);
    }
    // A caller can keep a closed Page indefinitely. Its completed document
    // and request history are no longer needed to service protocol events.
    recent.length = 0;
    page._documentRequest = page._downloadRequest = undefined;
    for (const frame of page.frames()) frame._documentRequest = frame._pendingDocument = undefined;
    dispatchers.length = 0;
    packets.clear();
    active.clear();
    inflight.clear();
    redirects.clear();
    paused.clear();
    deferredSw.clear();
  };
  page._routeRequest = event => {
    const id = event.networkId;
    const held = deferredSw.get(id);
    if (held) {
      deferredSw.delete(id);
      page._networkSignal({...held, _flushed: true});
    }
    let req = active.get(id);
    // Fetch.requestPaused can precede Network.requestWillBeSent. Give the
    // route and the eventual event the very same Request object.
    // Redirects reuse the network ID. An already intercepted active entry
    // is the previous hop even when its redirect response has not arrived.
    if (!req || (event.redirect && req._routeHeaders)) {
      req = new Request(page,{...event,requestId:id},event.resource,true, event.redirect ? req ?? redirects.get(id) : null);
      // A synthesized preflight never acquires a public request event.
      // Keep space for routes whose Network packet is still in flight.
      if (event.resource !== 'preflight') {
        if (paused.size >= 200) paused.delete(paused.keys().next().value);
        paused.set(id,req);
      }
    }
    const post = postBytes(page._driver.engine,event.request);
    if (post) req._post = post;
    const raw = fields(event.request.headers);
    req._routeHeaders = req._fields = raw;
    req._headersReady.finish(raw);
    return req;
  };
  page._networkSignal = ({name,data,mainFrame,resource,workerSession,workerFrame,frameSession,_flushed}) => {
    const id = data.requestId;
    if (name === 'requestheaders' || name === 'responseheaders') return track(id,null,name,data);
    if (name !== 'request' && deferredSw.has(id)) {
      const held = deferredSw.get(id);
      deferredSw.delete(id);
      page._networkSignal({...held, _flushed: true});
    }
    let request = active.get(id);
    if (name === 'request') {
      const info = data.request || data;
      // With context routing and an active service worker, Chromium emits the
      // page's requestWillBeSent before the worker's Fetch.requestPaused. Wait
      // for either the page pause or the SW-backed response to preserve order.
      if (!_flushed && !paused.has(id) && !workerSession && !frameSession &&
          page._driver.engine === 'chromium' && page._routing?.context &&
          page._context._serviceWorkers?.hasAny() && !/^(data|about):/.test(info.url) &&
          !info.url.endsWith('/favicon.ico') && resource !== 'websocket' && resource !== 'preflight') {
        deferredSw.set(id, {name,data,mainFrame,resource,workerSession,workerFrame,frameSession});
        return;
      }
      // Firefox links redirects by the previous ID. Chromium reuses the
      // request ID and supplies redirectResponse even when the URL changes.
      if (info.url.endsWith('/favicon.ico') || favicons.has(data.redirectedFrom) ||
          (data.redirectResponse && favicons.has(id))) {
        if (favicons.size >= 100) favicons.clear();
        favicons.add(id);
        return;
      }
      // A Chromium preflight can have resource type Other and no frame.
      // Keep explicitly requested OPTIONS visible to listeners and requests().
      if (/^(data|about):/.test(info.url) || resource === 'websocket' ||
          resource === 'preflight' || data.initiator?.type === 'preflight' ||
          (info.method === 'OPTIONS' && fields(info.headers).some(h => h.name.toLowerCase() === 'access-control-request-method'))) return;
      if (page._driver.engine === 'webkit' && resource === 'document' && page._pendingNavigation?.provisional &&
          !page._networkFrames.has(data.frameId)) {
        // WebKit swaps the main frame ID before commit. COOP may even send
        // the same document request again with a new process-local ID.
        mainFrame = true;
        const prior = page._pendingNavigation.request;
        if (prior && prior._loader === data.loaderId && prior.url() === info.url.split('#')[0] &&
            !data.redirectResponse && active.get(prior._id) === prior) {
          active.delete(prior._id);
          if (inflight.delete(prior._id)) inflight.add(id);
          prior._id = id;
          prior._frameId = data.frameId;
          prior._main = true;
          active.set(id,prior);
          return;
        }
      }
      if (data.redirectResponse && request) {
        respond(request,{response:data.redirectResponse});
        complete(request,data);
      }
      const prevId = data.redirectedFrom || (data.redirectResponse && id);
      request = paused.get(id) ?? new Request(page,data,resource,mainFrame,redirects.get(prevId));
      if (paused.delete(id)) {
        request._main = mainFrame;
        request._frameId = data.frameId;
        request._loader = data.loaderId ?? data.navigationId;
        request._resource = resource;
        startTiming(request, data);
        request._navigation = !!data.navigationId || resource === 'document';
      }
      if (workerSession || frameSession) request._bodySession = workerSession ?? frameSession;
      if (workerSession) request._frameId ||= workerFrame;
      redirects.delete(prevId);
      const incoming = page._documentRequest;
      // Firefox names no document for a resource and can report the first ones
      // of a document before its commit. Its response tells them apart.
      if (page._driver.engine === 'firefox' && mainFrame && !request.isNavigationRequest() &&
          incoming?._response && incoming._generation === page._generation) request._generation++;
      request._initialPopup = !!(page._opener && !page._generation && request.isNavigationRequest());
      if (mainFrame && request.isNavigationRequest()) page._documentRequest = request;
      const pending = page._pendingNavigation;
      if (pending && request.isNavigationRequest() && (mainFrame || pending.provisional)) pending.request = request;
      const frame = page._networkFrames.get(request._frameId);
      if (frame && request.isNavigationRequest()) frame._documentRequest = request;
      if (request.isNavigationRequest()) {
        const owner = mainFrame ? page.mainFrame() : frame;
        if (owner) {
          owner._pendingDocument = request;
          owner._interruptReads();
        }
      }
      if (resource !== 'eventsource') inflight.add(id);
      active.set(id,request);
      if (page._driver.engine === 'chromium') track(id,request);
      if (recent.length === 100) recent.shift();
      recent.push(request);
      if (maxDispatchers != null) {
        dispatchers.push(request);
        while (dispatchers.length > maxDispatchers) dispatchers.shift()._collected = true;
      }
      emit('request',request);
    } else if (request) {
      if (workerSession || frameSession) request._bodySession = workerSession ?? frameSession;
      if (name === 'response') {
        respond(request,data);
        if (page._driver.engine === 'webkit' && request.isNavigationRequest() && request._response.status() === 204)
          complete(request,data,'Aborted: 204 No Content');
      }
      if (name === 'requestfinished') complete(request,data);
      if (name === 'requestfailed') complete(request,data,data.blockedReason || data.errorText || data.errorCode || 'Request failed');
    } else if ((name === 'requestfinished' || name === 'requestfailed') && !redirects.has(id)) {
      // Ignored requests can still deliver ExtraInfo on either side of
      // requestWillBeSent. They have no Request to retire these packets.
      packets.delete(id);
      paused.delete(id);
    }
  };
}
