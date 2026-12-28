import { STATUS_CODES } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { types } from 'node:util';
import { compileURLGlob, headerList, matchesURL, isURLPattern } from './network.js';

function samePattern(a, b) {
  if (a === b) return true;
  if (types.isRegExp(a) && types.isRegExp(b)) return a.source === b.source && a.flags === b.flags;
  return false;
}

export function installRoutes(owner) {
  owner._routes = [];
  function update() {
    const pages = owner._context ? [owner] : owner.pages();
    for (const page of pages) page._refreshRoutes();
    return owner._driver.updateRoutes(pages);
  }
  owner.route = async (pattern, handler, {times = Infinity} = {}) => {
    if (owner.isClosed()) throw Error('Target page, context or browser has been closed');
    if (typeof handler !== 'function' || !(typeof pattern === 'string' || typeof pattern === 'function' || types.isRegExp(pattern) || isURLPattern(pattern)))
      throw TypeError('Expected a URL pattern and a route callback');
    if (times !== Infinity && (!Number.isInteger(times) || times < 1)) throw RangeError('Expected positive times');
    const base = (owner._context ?? owner)._baseURL;
    const matcher = typeof pattern === 'string' ? compileURLGlob(pattern,base) : pattern;
    const rule = {pattern, matcher, handler, times, active:new Map(), expire() {
      owner._routes = owner._routes.filter(r => r !== rule);
      return update();
    }};
    owner._routes.push(rule);
    await update();
  };
  async function remove(removed, behavior) {
    const pending = new Set();
    for (const rule of removed) {
      rule.times = 0;
      rule.ignoreErrors = behavior === 'ignoreErrors';
      for (const [resumed, state] of rule.active) {
        if (behavior === 'wait') {
          pending.add(resumed);
          continue;
        }
        const page = state.page;
        if (page._routes.length || page._context._routes.length) continue;
        // Chromium keeps Fetch enabled for auth challenges. Release the
        // paused request before restoring the cache. An ignored handler
        // must not leave a timer that will fail a later operation either.
        if (rule.ignoreErrors || (page._driver.engine === 'chromium' && page._context._httpCredentials)) {
          state.cancel(state.result ?? {action:'continue'});
          pending.add(resumed);
        }
      }
    }
    if (pending.size) await Promise.allSettled(pending);
    await update();
  }
  owner.unroute = async (pattern, handler) => {
    const removed = [];
    owner._routes = owner._routes.filter(rule => {
      if (!samePattern(rule.pattern,pattern) || (handler && rule.handler !== handler)) return true;
      removed.push(rule);
      return false;
    });
    await remove(removed, 'default');
  };
  owner.unrouteAll = async ({behavior = 'default'} = {}) => {
    await remove(owner._routes.splice(0), behavior);
  };
}

const forbidden = new Set(['accept-charset','accept-encoding','access-control-request-headers','access-control-request-method',
  'connection','content-length','cookie','date','dnt','expect','host','keep-alive','origin','referer','set-cookie',
  'te','trailer','transfer-encoding','upgrade','via']);
function protectedHeader({name,value}) {
  const key = name.toLowerCase();
  return forbidden.has(key) || key.startsWith('proxy-') || key.startsWith('sec-') ||
    (['x-http-method','x-http-method-override','x-method-override'].includes(key) && /^(connect|track|trace)$/i.test(value));
}

function applyHeaders(request, list) {
  // Let the browser compute length and use the latest cookies from its jar.
  const original = request._routeHeaders.filter(h => protectedHeader(h) && !/^(content-length|cookie|host)$/i.test(h.name));
  const headers = [...list.filter(h => !protectedHeader(h)), ...original];
  request._fields = request._overrides = headers;
  return headers;
}

function override(request, options, changes) {
  if (options.url !== undefined) {
    if (new URL(options.url).protocol !== new URL(request.url()).protocol)
      throw Error('New URL must have same protocol as overridden URL');
    request._url = changes.url = options.url;
  }
  if (options.method !== undefined) request._method = changes.method = options.method;
  if (options.headers) {
    changes.headers = applyHeaders(request,headerList(options.headers,true));
  }
  if (options.postData !== undefined) {
    const data = options.postData;
    request._post = Buffer.from(typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data));
    changes.postData = request._post.toString('base64');
  }
}

const mime = {'.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.html':'text/html','.js':'text/javascript','.css':'text/css','.json':'application/json','.txt':'text/plain'};
async function fulfill({response,status = response?.status(),json,body,contentType,headers,path}, request, engine) {
  status ??= 200;
  if (!Number.isInteger(status) || status < 100 || status > 999) throw RangeError('Invalid response status');
  if (engine === 'webkit' && status >= 300 && status < 400) throw Error('Cannot fulfill with redirect status: ' + status);
  if (json !== undefined && body !== undefined) throw Error('body and json are mutually exclusive');
  const fields = new Map(Object.entries(headers ?? response?.headers() ?? {}).map(([k,v]) => [k.toLowerCase(), String(v)]));
  if (json !== undefined) {
    body = JSON.stringify(json);
    contentType ??= fields.get('content-type') ?? 'application/json';
  } else if (path !== undefined) {
    body = await readFile(path);
    contentType ??= mime[extname(path).toLowerCase()] ?? 'application/octet-stream';
  } else if (body === undefined && response) body = await response.body();
  if (response && !headers) {
    // The API client has already decoded the body.
    fields.delete('content-length');
    fields.delete('transfer-encoding');
    fields.delete('content-encoding');
  }
  if (contentType) fields.set('content-type', contentType);
  const bytes = Buffer.from(body ?? '');
  if (bytes.length > 11000000) throw RangeError('Route body too large');
  if (bytes.length && !fields.has('content-length')) fields.set('content-length',String(bytes.length));
  const origin = request.headers().origin;
  if (origin && new URL(request.url()).origin !== origin && !fields.has('access-control-allow-origin')) {
    fields.set('access-control-allow-origin',origin);
    fields.set('access-control-allow-credentials','true');
    fields.set('vary','Origin');
  }
  const values = [];
  for (const [name,value] of fields) {
    if (name !== 'set-cookie') values.push(...headerList({[name]:value}));
    else {
      const cookies = value.split('\n');
      for (const cookie of cookies) headerList({[name]:cookie});
      if (engine === 'webkit') values.push({name,value:cookies.join('\n')});
      else for (const value of cookies) values.push({name,value});
    }
  }
  const statusText = status === 422 ? 'Unprocessable Entity' : STATUS_CODES[status] || 'Unknown';
  return {action:'fulfill',status,statusText,body:bytes.toString('base64'),
    mimeType:fields.get('content-type')?.split(';')[0].trim() || 'text/plain',
    headers:values};
}

// Cancel a request the way a new navigation does.
const cancelled = {chromium:'Aborted', firefox:'aborted', webkit:'Cancellation'};
const codes = ['Aborted','AccessDenied','AddressUnreachable','BlockedByClient','BlockedByResponse','ConnectionAborted',
  'ConnectionClosed','ConnectionFailed','ConnectionRefused','ConnectionReset','InternetDisconnected','NameNotResolved','TimedOut','Failed'];

export async function resolveRoute(rules, event, page, resumed, state) {
  if (!page || /^(data|about):/.test(event.url)) return {action:'continue'};
  // Favicons have no public request or route. When interception is active,
  // keep this otherwise invisible request from reaching the server.
  if (event.url.endsWith('/favicon.ico')) {
    if (!rules.length) return {action:'continue'};
    return {action:'abort', reason:cancelled[page._driver.engine]};
  }
  const request = page._routeRequest(event);
  const engine = page._driver.engine;
  if (event.redirect || request.redirectedFrom()) {
    const inherited = request.redirectedFrom()?._overrides;
    if (engine !== 'chromium' || !inherited) return {action:'continue'};
    const list = request.method() === 'GET' ? inherited.filter(h => !/^content-(type|length)$/i.test(h.name)) : inherited;
    return {action:'continue',headers:applyHeaders(request,list)};
  }
  const headers = request.headers();
  if (request.method() === 'OPTIONS' && headers['access-control-request-method']) {
    return fulfill({status:204, headers:{
      'access-control-allow-methods':headers['access-control-request-method'],
      'access-control-allow-headers':headers['access-control-request-headers'] || '*',
      'access-control-allow-origin':headers.origin || '*',
      'access-control-allow-credentials':'true',
    }},request,engine);
  }
  const changes = {};
  for (const match of rules.slice().reverse()) {
    if (page._closing) return {action:'abort'};
    if (!match.times || !matchesURL(match.matcher,request.url())) continue;
    // Disabling interception in WebKit releases pending requests. Reserve
    // this invocation now, but keep interception enabled until it resumes.
    if (!--match.times) resumed.then(() => match.expire()).catch(error => { page._eventFailure = error; });
    const decision = Promise.withResolvers();
    let handled = false, returned = false;
    function check() {
      if (handled) throw Error('Route is already handled!');
    }
    function set(value) {
      check();
      handled = true;
      // A handler can continue the request and then await page.close()
      // before it returns. Preserve an already selected terminal action.
      if (value.action !== 'fallback') state.result = value;
      decision.resolve(value);
      // A route retained by the caller may block the renderer (sync XHR).
      // Do not let the next evaluation overtake its native continuation.
      return returned ? resumed : Promise.resolve();
    }
    const route = {
      request: () => request,
      // HAR replay only: see installHar().
      async _stall() { return set({action:'stall'}); },
      async _redirectNavigation(url) {
        check();
        page._redirectNavigation(request, url);
        return set({action:'abort', reason:cancelled[engine]});
      },
      async fetch({url, method, headers, postData, ...options} = {}) {
        const data = postData === undefined ? request.postDataBuffer() ?? undefined : postData;
        const fields = Object.fromEntries(headerList(headers ?? request.headers(),true)
          .filter(h => !/^(host|cookie|content-length|connection|accept-encoding|transfer-encoding)$/i.test(h.name))
          .map(h => [h.name,h.value]));
        try {
          return await page.request.fetch(url ?? request.url(), {...options, method:method ?? request.method(), headers:fields, data});
        } catch (error) {
          if (error instanceof Error && /has been closed|is disposed|closed/i.test(error.message) && !error.message.includes('unrouteAll')) {
            error.message += "\nConsider awaiting `await page.unrouteAll({ behavior: 'ignoreErrors' })` before the end of the test to ignore remaining routes in flight.";
          }
          throw error;
        }
      },
      async continue(options = {}) {
        check();
        override(request,options,changes);
        request._routed = 'Continued';
        page._context?.tracing?._event(page, 'route.continue');
        return set({action:'continue',...changes, continuedRequestId:event.networkId});
      },
      async fallback(options = {}) { check(); override(request,options,changes); return set({action:'fallback'}); },
      async abort(code = 'failed') {
        check();
        const cdp = codes.find(c => c.toLowerCase() === code);
        if (!cdp) throw Error('Unknown error code: ' + code);
        request._routed = 'Aborted';
        const wk = {aborted:'Cancellation',blockedbyclient:'Cancellation',accessdenied:'AccessControl',timedout:'Timeout'};
        return set({action:'abort',reason:engine === 'chromium' ? cdp : engine === 'firefox' ? code : wk[code] || 'General'});
      },
      async fulfill(options = {}) {
        check();
        const result = await fulfill(options,request,engine);
        const done = set(result);
        request._routed = 'Fulfilled';
        page._context?.tracing?._event(page, 'route.fulfill');
        request._fulfilled = result.body;
        return done;
      },
    };
    // Disabling interception releases pending requests in the browser. The
    // callback may return before the driver has sent its deferred decision.
    match.active.set(resumed, state);
    resumed.then(() => match.active.delete(resumed));
    let handlerError;
    const handlerPromise = Promise.resolve()
      .then(() => match.handler(route, request))
      .catch(error => {
        if (match.ignoreErrors) {
          if (!handled) set({action:'fallback'});
          return;
        }
        if (!handled) { decision.reject(error); return; }
        handlerError = error;
        setTimeout(() => { throw error; }, 0);
      })
      .finally(() => { returned = true; });
    const result = await decision.promise;
    if (result.action !== 'fallback') return result;
    await handlerPromise;
    if (handlerError) throw handlerError;
  }
  return {action:'continue',...changes};
}
