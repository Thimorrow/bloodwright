// HAR 1.2 recording of APIRequestContext.tracing, standalone or of a browser
// context. The driver reports neither redirect hops nor the headers it sent, so
// while recording this follows redirects itself, one driver call per hop, and
// rebuilds the request headers from the rules of api/http.blood.
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { getCallSites, types } from 'node:util';
import { fileURLToPath } from 'node:url';
import { CookieJar } from './api-cookies.js';
import { ZipWriter } from './har-zip.js';
import { compileURLGlob, matchesURL } from './network.js';

const textual = /^(text\/.*?|application\/(json|(x-)?javascript|xml.*?|ecmascript|graphql|x-www-form-urlencoded)|image\/svg(\+xml)?|application\/.*?(\+json|\+xml))(;\s*charset=.*)?$/i;
const extensions = {'application/json':'json', 'application/x-www-form-urlencoded':'dat', 'text/html':'html', 'text/plain':'txt',
  'text/css':'css', 'text/javascript':'js', 'application/javascript':'js', 'image/png':'png', 'image/jpeg':'jpeg'};

const find = (headers, name) => headers.findLast(h => h.name.toLowerCase() === name)?.value;
const without = (headers, ...names) => headers.filter(h => !names.includes(h.name.toLowerCase()));

function setHeader(headers, name, value) {
  const at = headers.findIndex(h => h.name.toLowerCase() === name.toLowerCase());
  if (at < 0) headers.push({name, value});
  else headers[at] = {name, value};
}

function nameValue(text) {
  const at = text.indexOf('=');
  return at < 0 ? {name:'', value:text.trim()} : {name:text.slice(0, at).trim(), value:text.slice(at + 1).trim()};
}

function isoDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function parseCookie(text) {
  const [pair, ...attributes] = text.split(/; */);
  const cookie = nameValue(pair);
  for (const attribute of attributes) {
    const at = attribute.indexOf('=');
    const name = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at < 0 ? '' : attribute.slice(at + 1).trim();
    if (name === 'domain' || name === 'path') cookie[name] = value;
    else if (name === 'expires') cookie.expires = isoDate(value);
    else if (name === 'max-age') cookie.expires = isoDate(Date.now() + Number(value) * 1000);
    else if (name === 'httponly') cookie.httpOnly = true;
    else if (name === 'secure') cookie.secure = true;
    else if (name === 'samesite') cookie.sameSite = value;
  }
  return cookie;
}

// The headers the driver sends, as far as the client can know them.
async function sentHeaders(worker, context, url, headers, body) {
  const sent = [...headers];
  const add = (name, value) => { if (find(sent, name.toLowerCase()) === undefined) sent.push({name, value}); };
  setHeader(sent, 'Host', url.host);
  add('Accept', '*/*');
  add('Accept-Encoding', 'gzip,deflate,br');
  add('Connection', 'close');
  if (url.username || url.password)
    add('Authorization', 'Basic ' + Buffer.from(decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password)).toString('base64'));
  const {cookies} = await worker.send('storageState', {context});
  const matching = await new CookieJar({cookies}).cookies(url.href);
  if (matching.length) add('Cookie', matching.map(c => c.name + '=' + c.value).join('; '));
  if (body) setHeader(sent, 'Content-Length', String(body.length));
  return sent;
}

// The URL of the first hop, resolved as the driver does it.
function requestURL(payload, baseURL) {
  const url = new URL(payload.url, baseURL || undefined);
  for (const {name, value} of payload.params) url.searchParams.append(name, value);
  url.hash = '';
  return url;
}

function timings(timing = {}) {
  const phase = (start, end) => start >= 0 && end >= start ? Math.round((end - start) * 1000) / 1000 : -1;
  return {
    blocked:-1, dns:phase(timing.domainLookupStart, timing.domainLookupEnd), connect:phase(timing.connectStart, timing.connectEnd),
    ssl:phase(timing.secureConnectionStart, timing.connectEnd), send:-1,
    wait:phase(timing.requestStart, timing.responseStart), receive:phase(timing.responseStart, timing.responseEnd),
  };
}

// The certificate as APIResponse.securityDetails() reports it.
function securityDetails({protocol, certificates}) {
  const certificate = new X509Certificate(certificates);
  const {subject, issuer} = certificate.toLegacyObject();
  const commonName = name => [name?.CN].flat()[0];
  const seconds = date => Math.floor(Date.parse(date) / 1000);
  return {protocol, subjectName:commonName(subject), issuer:commonName(issuer),
    validFrom:seconds(certificate.validFrom), validTo:seconds(certificate.validTo)};
}

// Replace the file as a whole. rename() does not follow a link at the target.
async function replaceFile(path, data) {
  const temporary = join(dirname(path), '.' + basename(path) + '.' + randomUUID());
  try {
    await writeFile(temporary, data, {flag:'wx', mode:0o600});
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, {force:true});
    throw error;
  }
}

class Recording {
  #path;
  #content;
  #full;
  #matcher;
  #version;
  #entries = [];
  #files = new Map();

  constructor(path, options, baseURL, version) {
    if (typeof path !== 'string' || !path) throw TypeError('HAR path must be a non-empty string');
    const content = options.content ?? (/\.zip$/i.test(path) ? 'attach' : 'embed');
    const mode = options.mode ?? 'full';
    if (!['embed', 'attach', 'omit'].includes(content)) throw TypeError('HAR content: expected one of (embed|attach|omit)');
    if (!['full', 'minimal'].includes(mode)) throw TypeError('HAR mode: expected one of (full|minimal)');
    const {urlFilter} = options;
    if (urlFilter !== undefined && typeof urlFilter !== 'string' && !types.isRegExp(urlFilter))
      throw TypeError('The HAR URL filter must be a string or a regular expression');
    this.#path = resolve(path);
    this.#content = content;
    this.#full = mode === 'full';
    this.#matcher = typeof urlFilter === 'string' && urlFilter ? compileURLGlob(urlFilter, baseURL) : urlFilter;
    this.#version = version;
  }

  #attach(body, mimeType) {
    const extension = extensions[mimeType.split(';')[0].trim().toLowerCase()] ?? 'dat';
    const name = createHash('sha1').update(body).digest('hex') + '.' + extension;
    this.#files.set(name, body);
    return name;
  }

  // Returns the entry, to be completed by the response or the failure.
  #begin(method, url, headers, body) {
    if (this.#matcher && !matchesURL(this.#matcher, url.href)) return;
    const full = this.#full;
    const entry = {
      startedDateTime:isoDate(Date.now()), time:-1,
      request:{method, url:url.href, httpVersion:'HTTP/1.1',
        cookies:full ? headers.filter(h => h.name.toLowerCase() === 'cookie').flatMap(h => h.value.split(';').map(nameValue)) : [],
        headers, queryString:[...url.searchParams].map(([name, value]) => ({name, value})),
        headersSize:-1, bodySize:full ? body?.length ?? 0 : -1},
      response:{status:-1, statusText:'', httpVersion:'HTTP/1.1', cookies:[], headers:[], content:{size:-1, mimeType:'x-unknown'},
        headersSize:-1, bodySize:-1, redirectURL:''},
      cache:{}, timings:{send:-1, wait:-1, receive:-1},
    };
    if (body) {
      const mimeType = find(headers, 'content-type') ?? 'application/octet-stream';
      const type = mimeType.split(';')[0].trim().toLowerCase();
      const postData = entry.request.postData = {mimeType, text:'', params:[]};
      if (this.#content === 'embed' && type !== 'application/octet-stream') postData.text = body.toString();
      if (this.#content === 'attach') postData._file = this.#attach(body, mimeType);
      if (type === 'application/x-www-form-urlencoded')
        postData.params = [...new URLSearchParams(body.toString())].map(([name, value]) => ({name, value}));
    }
    // Only a trace orders its requests by this clock. It is not part of a HAR.
    Object.defineProperty(entry, 'started', {value:performance.now()});
    this.#entries.push(entry);
    return entry;
  }

  #respond(entry, result, body, started) {
    const headers = result.headers.map(({name, value}) => ({name, value}));
    const response = entry.response;
    Object.assign(response, {status:result.status, statusText:result.statusText, headers});
    response.content.mimeType = find(headers, 'content-type') ?? response.content.mimeType;
    if (!this.#full) return;
    response.cookies = headers.filter(h => h.name.toLowerCase() === 'set-cookie').map(h => parseCookie(h.value));
    entry.timings = timings(result.timing);
    const sum = Object.values(entry.timings).reduce((total, value) => value > 0 ? total + value : total, 0);
    entry.time = sum || performance.now() - started;
    if (result.serverAddr?.ipAddress) entry.serverIPAddress = result.serverAddr.ipAddress;
    if (result.serverAddr?.port) entry._serverPort = result.serverAddr.port;
    if (result.tls?.certificates) entry._securityDetails = securityDetails(result.tls);
    // The body of a followed redirect is not available.
    if (!body) return;
    const length = find(headers, 'content-length');
    response.bodySize = length !== undefined ? Number(length) : find(headers, 'content-encoding') ? -1 : body.length;
    response.content.size = body.length;
    if (response.bodySize >= 0) response.content.compression = Math.max(0, body.length - response.bodySize);
  }

  #body(content, body) {
    if (this.#content === 'attach') content._file = this.#attach(body, content.mimeType);
    if (this.#content !== 'embed') return;
    const text = textual.test(content.mimeType) && isUtf8(body);
    content.text = body.toString(text ? 'utf8' : 'base64');
    if (!text) content.encoding = 'base64';
  }

  // Performs one API request in the given driver context, which must have no
  // extra headers of its own, and records every hop.
  async fetch({worker, context, payload, defaults, lookup, decode}) {
    let headers = [];
    for (const {name, value} of [...defaults.extraHTTPHeaders, ...payload.headers]) setHeader(headers, name, value);
    let body = payload.hasBody ? Buffer.from(payload.bodyBase64, 'base64') : undefined;
    if (body && payload.defaultContentType && find(headers, 'content-type') === undefined)
      headers.push({name:'Content-Type', value:payload.defaultContentType});
    let method = payload.method.trim().toUpperCase();
    let url = requestURL(payload, defaults.baseURL), target = payload.url, params = payload.params;
    const timeout = payload.timeout ?? defaults.timeout;
    const maxRedirects = payload.maxRedirects ?? defaults.maxRedirects;
    const deadline = timeout ? performance.now() + timeout : undefined;
    for (let redirects = 0; ; redirects++) {
      const entry = this.#begin(method, url, await sentHeaders(worker, context, url, headers, body), body);
      const started = performance.now();
      let result;
      try {
        result = await worker.send('fetch', {context, lookup, payload:JSON.stringify({
          ...payload, url:target, params, method, headers, hasBody:!!body, bodyBase64:body?.toString('base64') ?? '',
          maxRedirects:0, failOnStatusCode:false,
          timeout:deadline ? Math.max(1, Math.ceil(deadline - started)) : 0,
        })});
      } catch (error) {
        if (entry) entry.response._failureText = error.message;
        throw error;
      }
      const location = [301, 302, 303, 307, 308].includes(result.status) ? find(result.headers, 'location') : undefined;
      const follow = location !== undefined && maxRedirects > 0;
      // A decoding failure is reported by the caller, which decodes again.
      const decoded = {...result};
      if (!follow) await decode(decoded).catch(() => {});
      const received = follow ? undefined : Buffer.from(decoded.bodyBase64 ?? '', 'base64');
      const next = follow ? new URL(location, result.url) : undefined;
      if (entry) {
        if (next) entry.response.redirectURL = next.href;
        this.#respond(entry, result, received, started);
        if (received) this.#body(entry.response.content, received);
      }
      if (!follow) {
        if (location === undefined && (payload.failOnStatusCode ?? defaults.failOnStatusCode) && (result.status < 200 || result.status >= 400)) {
          let preview = received.toString('utf8');
          if (preview.length > 1000) preview = preview.slice(0, 997) + '...';
          throw Object.assign(Error(`fetch: ${result.status} ${result.statusText}` + (preview ? '\nResponse text:\n' + preview : '')),
            {code:'http_status'});
        }
        return result;
      }
      if (redirects >= maxRedirects)
        throw Object.assign(Error(`fetch: Max redirect count exceeded (${maxRedirects})`), {code:'max_redirects'});
      if (!['http:', 'https:'].includes(next.protocol))
        throw Object.assign(Error(`fetch: Redirect to unsupported scheme: ${next.protocol}`), {code:'unsupported_scheme'});
      next.hash = '';
      if (next.origin !== url.origin) headers = without(headers, 'authorization', 'proxy-authorization', 'cookie');
      if ((result.status === 303 && method !== 'HEAD' && method !== 'GET') ||
          ((result.status === 301 || result.status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = without(headers, 'content-type', 'content-length', 'transfer-encoding', 'content-encoding');
      }
      url = next;
      target = next.href;
      params = [];
      payload = {...payload, defaultContentType:undefined};
    }
  }

  // The whole document can exceed the longest string V8 can build, so it is
  // written entry by entry.
  * #document() {
    yield '{"log":{"version":"1.2","creator":' +
      JSON.stringify({name:'Playwright', version:this.#version, comment:'Recorded by Bloodwright'}) + ',"entries":[';
    for (const [i, entry] of this.#entries.entries()) yield (i ? ',' : '') + JSON.stringify(entry);
    yield ']}}\n';
  }

  contents() { return {entries:this.#entries, files:this.#files}; }

  async save() {
    await mkdir(dirname(this.#path), {recursive:true});
    if (!/\.zip$/i.test(this.#path)) {
      for (const [name, body] of this.#files) await replaceFile(join(dirname(this.#path), name), body);
      return replaceFile(this.#path, this.#document());
    }
    const zip = new ZipWriter();
    for (const [name, body] of this.#files) await zip.add(name, body);
    await zip.addChunks('har.har', this.#document());
    await replaceFile(this.#path, zip.output());
  }
}

// The network part of a trace chunk. Requests of an APIRequestContext belong to
// no page, a trace reader finds their owner through _apiRequestRef.
export class RequestTrace {
  #recording;
  #owner;
  #started = Date.now();
  #monotonic = performance.now();
  #title;

  constructor(owner, title, version) {
    this.#owner = owner;
    this.#title = title;
    this.#recording = new Recording('trace.zip', {content:'attach'}, undefined, version);
  }

  get _recording() { return this.#recording; }

  // Returns the files of the chunk, or nothing if it saw no request.
  finish(includeEmpty = false) {
    const {entries, files} = this.#recording.contents();
    if (!entries.length && !includeEmpty) return [];
    const header = {version:10, type:'context-options', origin:'library', browserName:'', platform:process.platform,
      wallTime:this.#started, monotonicTime:this.#monotonic, ...(this.#title && {title:this.#title}), options:{}, sdkLanguage:'javascript'};
    const place = part => part?._file ? {...part, _file:'resources/' + part._file} : part;
    const lines = entries.map(entry => JSON.stringify({type:'resource-snapshot', snapshot:{...entry, _apiRequestRef:this.#owner, _monotonicTime:entry.started,
      request:{...entry.request, postData:place(entry.request.postData)},
      response:{...entry.response, content:place(entry.response.content)}}}));
    return [{suffix:'.trace', body:Buffer.from(JSON.stringify(header) + '\n')}, {suffix:'.network', body:Buffer.from(lines.join('\n') + '\n')},
      ...[...files].map(([name, body]) => ({name:'resources/' + name, body}))];
  }
}

let nextOwner = 1;

/** The `tracing` object of an APIRequestContext. */
export class APIRequestTracing {
  #owner = 'request-context@' + nextOwner++;
  #manual;
  #trace;
  #defaults;
  #version;
  #recording;

  constructor(defaults, version) {
    this.#defaults = defaults;
    this.#version = version;
  }

  get recording() { return this.#recording; }
  // One request goes through a single recorder. An explicit HAR has priority.
  get recorder() { return this.#recording ?? (this.#manual?.snapshots ? this.#manual.trace._recording : this.#trace?._recording); }

  _startTrace(title) { this.#trace = new RequestTrace(this.#owner, title, this.#version); }
  _stopTrace() {
    const trace = this.#trace;
    this.#trace = undefined;
    return trace?.finish() ?? [];
  }

  async start({title, snapshots = false} = {}) {
    if (this.#manual) throw Error('Tracing has already been started');
    if (this.#recording) throw Error('Stop HAR recording before starting a request trace');
    this.#manual = {trace:new RequestTrace(this.#owner, title, this.#version), snapshots,
      events:[], files:[], stacks:[]};
  }

  _beginRequest(method, url) {
    const active = this.#manual;
    if (!active) return;
    const callId = randomUUID();
    const frames = [];
    for (const site of getCallSites({sourceMap:true})) {
      if (!site.scriptName.startsWith('file:')) continue;
      const file = fileURLToPath(site.scriptName);
      if (dirname(file) === import.meta.dirname) continue;
      let index = active.files.indexOf(file);
      if (index < 0) index = active.files.push(file) - 1;
      frames.push([index, site.lineNumber, site.columnNumber, site.functionName]);
    }
    active.stacks.push([callId, frames]);
    active.events.push({type:'before', callId, class:'APIRequestContext', method:'fetch',
      params:{method, url}, startTime:performance.now()});
    return error => active.events.push({type:'after', callId, endTime:performance.now(),
      ...(error && {error:{name:error.name, message:error.message}})});
  }

  async stop({path} = {}) {
    const active = this.#manual;
    if (!active) throw Error('Tracing has not been started');
    this.#manual = undefined;
    if (!path) return;
    const zip = new ZipWriter();
    const [header, ...resources] = active.trace.finish(true);
    const actions = active.events.map(event => JSON.stringify(event) + '\n').join('');
    await zip.add('trace.trace', Buffer.concat([header.body, Buffer.from(actions)]));
    await zip.add('trace.stacks', Buffer.from(JSON.stringify({files:active.files, stacks:active.stacks})));
    if (active.snapshots) {
      for (const {name, suffix, body} of resources) await zip.add(name ?? 'trace' + suffix, body);
    }
    await mkdir(dirname(path), {recursive:true});
    await replaceFile(path, zip.output());
  }

  async startHar(path, options = {}) {
    if (this.#manual) throw Error('Stop request tracing before starting a HAR recording');
    const {baseURL} = await this.#defaults();
    if (this.#recording) throw Error('HAR recording has already been started');
    const recording = new Recording(path, options, baseURL, this.#version);
    this.#recording = recording;
    const dispose = async () => { if (this.#recording === recording) await this.stopHar(); };
    return {dispose, [Symbol.asyncDispose]:dispose};
  }

  async stopHar() {
    const recording = this.#recording;
    if (!recording) throw Error('HAR recording has not been started');
    this.#recording = undefined;
    await recording.save();
  }
}
