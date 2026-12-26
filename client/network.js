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

export function matchesURL(pattern, url) {
  if (isURLPattern(pattern)) return pattern.test(url);
  if (typeof pattern === 'function') return pattern(new URL(url));
  if (types.isRegExp(pattern)) return new RegExp(pattern).test(url);
  if (!pattern || pattern === '**') return true;
  pattern = pattern.replaceAll('\\?', '?');
  if (!pattern.includes('*')) return url === pattern;
  const source = pattern.split(/(\*\*\/|\*\*|\*)/).map(piece => {
    if (piece === '**/') return '(?:.*/)?';
    if (piece === '**') return '.*';
    if (piece === '*') return '[^/]*';
    return piece.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  }).join('');
  return new RegExp('^' + source + '$').test(url);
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

class HeadersView {
  headers() { return combined(this._fields); }
  async allHeaders() { return combined(await this._raw()); }
  async headerValue(name) { return (await this.allHeaders())[name.toLowerCase()] ?? null; }
  async headersArray() { return (await this._raw()).map(h => ({...h})); }
}

// Keep the driver draining the pipe while waiting for the browser to finish a
// response, even if the last waitForEvent listener has already been removed.
function deferred(page) {
  const {promise,resolve} = Promise.withResolvers();
  let active = false, done = false;
  return {
    wait() {
      if (!active && !done) {
        active = true;
        page._networkWaits++;
        page._listen();
      }
      return promise;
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

export class Request extends HeadersView {
  constructor(page, data, resource, main, previous) {
    super();
    const request = data.request || data;
    this._page = page;
    this._id = data.requestId;
    this._main = main;
    this._frameId = data.frameId;
    this._loader = data.loaderId;
    this._generation = page._generation;
    this._url = request.url.split('#')[0];
    this._method = request.method;
    this._resource = resource;
    this._navigation = !!data.navigationId || resource === 'document';
    this._fields = fields(request.headers);
    this._post = postBytes(page._driver.engine,request);
    this._previous = previous ?? null;
    if (previous) previous._next = this;
    this._headersReady = deferred(page);
    this._responseReady = deferred(page);
    this._complete = deferred(page);
    if (page._driver.engine === 'firefox') this._headersReady.finish(this._fields);
  }
  url() { return this._url; }
  resourceType() { return this._resource; }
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

class Response extends HeadersView {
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
  _raw() { return this._request._responseFields ?? this._fields; }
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
    return {ipAddress:addr.slice(0,split), port:Number(addr.slice(split+1))};
  }
  async securityDetails() { return this._data.securityDetails ?? null; }
  async body() {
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
  const active = new Map(), redirects = new Map(), paused = new Map();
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
    if (entry.requestheaders[i]) item._headersReady.finish(entry.requestheaders[i]);
    if (entry.responseheaders[i]) item._responseFields = entry.responseheaders[i];
  }
  const recent = [];
  let lastActivity = performance.now();
  page._networkIdle = () => !active.size && performance.now() - lastActivity >= 500;
  page._networkWaits = 0;
  page._networkFrames = new Map();
  page._framePaths = new Map();
  page._frameSignal = (name,{frameId,parentFrameId,reason}) => {
    page._framesDirty = true;
    if (name === 'framedetached') {
      if (reason === 'swap') return;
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
      if (req === page._documentRequest || (req._loader && req._loader === data.frame?.loaderId)) continue;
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
      const result = await command('network.body','',request._id);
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
    const raw = response._data.requestHeaders;
    if (raw && Object.keys(raw).length) {
      if (!Object.keys(raw).some(k => k.toLowerCase()==='host')) raw.Host = new URL(request.url()).host;
      request._headersReady.finish(fields(raw));
    } else request._headersReady.finish(request._fields);
    request._responseReady.finish(response);
    emit('response',response);
  }
  function complete(request, data, errorText) {
    lastActivity = performance.now();
    active.delete(request._id);
    request._end = data;
    request._responseReady.finish(null);
    request._headersReady.finish(request._fields);
    if (errorText) request._failure = {errorText};
    request._complete.finish(errorText ? Error('Response body unavailable, page closed or navigated away: ' + errorText) : null);
    if (request._response?.status() >= 300 && request._response.status() < 400 && request._response.headers().location) {
      if (redirects.size >= 100) redirects.delete(redirects.keys().next().value);
      redirects.set(request._id,request);
    }
    if (!redirects.has(request._id)) packets.delete(request._id);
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
      req._responseReady.finish(null);
      req._headersReady.finish(req._fields);
      req._complete.finish(Error('Target page, context or browser has been closed'));
    }
    packets.clear();
    active.clear();
    redirects.clear();
    paused.clear();
  };
  page._routeRequest = event => {
    const id = event.networkId;
    let req = active.get(id);
    // Fetch.requestPaused can precede Network.requestWillBeSent. Give the
    // route and the eventual event the very same Request object.
    // Redirects reuse the network ID. An already intercepted active entry
    // is the previous hop even when its redirect response has not arrived.
    if (!req || (event.redirect && req._routeHeaders)) {
      req = new Request(page,{...event,requestId:id},event.resource,true, event.redirect ? req ?? redirects.get(id) : null);
      if (paused.size >= 200) paused.delete(paused.keys().next().value);
      paused.set(id,req);
    }
    const post = postBytes(page._driver.engine,event.request);
    if (post) req._post = post;
    const raw = fields(event.request.headers);
    req._routeHeaders = req._fields = raw;
    req._headersReady.finish(raw);
    return req;
  };
  page._networkSignal = ({name,data,mainFrame,resource}) => {
    const id = data.requestId;
    if (name === 'requestheaders' || name === 'responseheaders') return track(id,null,name,data);
    let request = active.get(id);
    if (name === 'request') {
      const info = data.request || data;
      if (/^(data|about):/.test(info.url) || info.url.endsWith('/favicon.ico') || resource === 'websocket' ||
          resource === 'preflight' || (info.method === 'OPTIONS' && !data.isIntercepted && !data.request)) return;
      if (data.redirectResponse && request) {
        respond(request,{response:data.redirectResponse});
        complete(request,data);
      }
      const prevId = data.redirectedFrom || (data.redirectResponse && id);
      request = paused.get(id) ?? new Request(page,data,resource,mainFrame,redirects.get(prevId));
      if (paused.delete(id)) {
        request._main = mainFrame;
        request._frameId = data.frameId;
        request._loader = data.loaderId;
        request._resource = resource;
        request._navigation = !!data.navigationId || resource === 'document';
      }
      redirects.delete(prevId);
      request._initialPopup = !!(page._opener && !page._generation && request.isNavigationRequest());
      if (mainFrame && request.isNavigationRequest()) page._documentRequest = request;
      const frame = page._networkFrames.get(request._frameId);
      if (frame && request.isNavigationRequest()) frame._documentRequest = request;
      lastActivity = performance.now();
      active.set(id,request);
      if (page._driver.engine === 'chromium') track(id,request);
      if (recent.length === 100) recent.shift();
      recent.push(request);
      emit('request',request);
    } else if (request) {
      if (name === 'response') respond(request,data);
      if (name === 'requestfinished') complete(request,data);
      if (name === 'requestfailed') complete(request,data,data.blockedReason || data.errorText || data.errorCode || 'Request failed');
    }
  };
}
