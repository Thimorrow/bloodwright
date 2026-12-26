import { STATUS_CODES } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { headerList, matchesURL } from './network.js';

export function rule(pattern, handler, {times = Infinity} = {}) {
  if (typeof handler !== 'function' || !(typeof pattern === 'string' || typeof pattern === 'function' || pattern instanceof RegExp))
    throw TypeError('Expected a URL pattern and a route callback');
  if (times !== Infinity && (!Number.isInteger(times) || times < 1)) throw RangeError('Expected positive times');
  return {pattern, handler, times};
}

const forbidden = new Set(['host','cookie','trailer','transfer-encoding','connection','content-length','upgrade','keep-alive']);
function override(request, options, changes) {
  if (options.url !== undefined) {
    if (new URL(options.url).protocol !== new URL(request.url()).protocol)
      throw Error('New URL must have same protocol as overridden URL');
    request._url = changes.url = options.url;
  }
  if (options.method !== undefined) request._method = changes.method = options.method;
  if (options.headers) {
    const headers = headerList(options.headers,true).filter(h=>!forbidden.has(h.name.toLowerCase()));
    request._fields = request._overrides = changes.headers = headers;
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
    contentType ??= 'application/json';
  } else if (path !== undefined) {
    body = await readFile(path);
    contentType ??= mime[extname(path).toLowerCase()] ?? 'application/octet-stream';
  } else if (body === undefined && response) body = await response.body();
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
  return {action:'fulfill',status,statusText:STATUS_CODES[status] || 'Unknown',body:bytes.toString('base64'),
    mimeType:fields.get('content-type')?.split(';')[0] || 'text/plain',
    headers:Array.from(fields, ([name,value]) => ({name,value}))};
}

const codes = ['Aborted','AccessDenied','AddressUnreachable','BlockedByClient','BlockedByResponse','ConnectionAborted',
  'ConnectionClosed','ConnectionFailed','ConnectionRefused','ConnectionReset','InternetDisconnected','NameNotResolved','TimedOut','Failed'];

export async function resolveRoute(rules, event, page) {
  if (!page || event.redirect || event.url.endsWith('/favicon.ico')) return {action:'continue'};
  const request = page._routeRequest(event);
  const engine = page._driver.engine;
  if (request.redirectedFrom()) return {action:'continue'};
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
    if (!match.times || !matchesURL(match.pattern,request.url())) continue;
    match.times--;
    const decision = Promise.withResolvers();
    let handled = false;
    function set(value) {
      if (handled) throw Error('Route already handled');
      handled = true;
      decision.resolve(value);
      return Promise.resolve();
    }
    const route = {
      request: () => request,
      async continue(options = {}) { override(request,options,changes); return set({action:'continue',...changes}); },
      async fallback(options = {}) { override(request,options,changes); return set({action:'fallback'}); },
      async abort(code = 'failed') {
        const cdp = codes.find(c => c.toLowerCase() === code);
        if (!cdp) throw Error('Unknown error code: ' + code);
        const wk = {aborted:'Cancellation',blockedbyclient:'Cancellation',accessdenied:'AccessControl',timedout:'Timeout'};
        return set({action:'abort',reason:engine === 'chromium' ? cdp : engine === 'firefox' ? code : wk[code] || 'General'});
      },
      async fulfill(options) {
        const result = await fulfill(options,request,engine);
        request._fulfilled = true;
        return set(result);
      },
    };
    await match.handler(route,request);
    const result = await decision.promise;
    if (result.action !== 'fallback') return result;
  }
  return {action:'continue',...changes};
}
