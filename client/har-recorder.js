// Writes the network activity of a context as HAR 1.2. The entry format
// follows HarTracer and HarRecorder of Playwright 1.66.1 (Apache-2.0).
// Values which the driver does not report stay -1 or absent.
import { isUtf8 } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { types } from 'node:util';
import { PLAYWRIGHT_VERSION } from './api.js';
import { ZipWriter } from './har-zip.js';
import { compileURLGlob, matchesURL } from './network.js';

// Title and load times are optional. A busy page must not delay closing.
const PAGE_TIMEOUT = 5000;
const textual = /^(text\/.*?|application\/(json|(x-)?javascript|xml.*?|ecmascript|graphql|x-www-form-urlencoded)|image\/svg(\+xml)?|application\/.*?(\+json|\+xml))(;\s*charset=.*)?$/;
const extensions = {
  'application/gzip':'gz', 'application/javascript':'js', 'application/json':'json', 'application/jsonl':'jsonl', 'application/ld+json':'jsonld',
  'application/manifest+json':'webmanifest', 'application/pdf':'pdf', 'application/wasm':'wasm', 'application/xhtml+xml':'xhtml',
  'application/xml':'xml', 'application/zip':'zip', 'audio/mpeg':'mpga', 'audio/wav':'wav', 'font/otf':'otf', 'font/ttf':'ttf',
  'font/woff':'woff', 'font/woff2':'woff2', 'image/avif':'avif', 'image/gif':'gif', 'image/jpeg':'jpeg', 'image/png':'png',
  'image/svg+xml':'svg', 'image/webp':'webp', 'image/x-icon':'ico', 'text/css':'css', 'text/csv':'csv', 'text/html':'html',
  'text/javascript':'js', 'text/markdown':'markdown', 'text/plain':'txt', 'text/xml':'xml', 'video/mp4':'mp4', 'video/webm':'webm',
};

export function checkRecordHar(options) {
  if (options === undefined) return undefined;
  if (options === null || typeof options !== 'object') throw TypeError('recordHar must be an object');
  const {path, omitContent, urlFilter} = options;
  if (typeof path !== 'string' || !path) throw TypeError('recordHar.path must be a non-empty string');
  const content = options.content ?? (omitContent ? 'omit' : /\.zip$/i.test(path) ? 'attach' : 'embed');
  const mode = options.mode ?? 'full';
  if (!['embed', 'attach', 'omit'].includes(content)) throw TypeError('HAR content: expected one of (embed|attach|omit)');
  if (!['full', 'minimal'].includes(mode)) throw TypeError('HAR mode: expected one of (full|minimal)');
  if (urlFilter !== undefined && typeof urlFilter !== 'string' && !types.isRegExp(urlFilter))
    throw TypeError('The HAR URL filter must be a string or a regular expression');
  return {path:resolve(path), content, mode, urlFilter};
}

// Replace the file as a whole. Opening the target itself could follow a link
// and a failed update would destroy the previous recording.
async function replaceFile(path, chunks) {
  const info = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (info && !info.isFile()) throw Error('Cannot save HAR data, not a regular file: ' + path);
  const temporary = join(dirname(path), '.' + basename(path) + '.' + randomUUID());
  const file = await open(temporary, 'wx', 0o600);
  try {
    try { for (const chunk of chunks) await file.appendFile(chunk); }
    finally { await file.close(); }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, {force:true});
    throw error;
  }
}

// Attachments beside a plain HAR are written as they arrive, those of an
// archive are kept compressed until the end.
class HarOutput {
  #path;
  #zip;
  #names = new Set();
  #tail = Promise.resolve();
  #error;
  #resources;

  constructor(path, resourcesDir) {
    this.#path = path;
    this.#resources = resourcesDir ?? dirname(path);
    if (/\.zip$/i.test(path)) this.#zip = new ZipWriter();
  }

  attach(body, mimeType) {
    const extension = extensions[mimeType.split(';')[0].trim().toLowerCase()] ?? 'dat';
    const name = createHash('sha1').update(body).digest('hex') + '.' + extension;
    // _file is relative to the directory of the HAR file.
    const file = this.#zip ? name : relative(dirname(this.#path), join(this.#resources, name)).split(sep).join('/');
    if (this.#names.has(name)) return file;
    this.#names.add(name);
    this.#tail = this.#tail.then(async () => {
      if (this.#zip) return this.#zip.add(name, body);
      await mkdir(this.#resources, {recursive:true});
      await replaceFile(join(this.#resources, name), [body]);
    }).catch(error => { this.#error ??= error; });
    return file;
  }

  async save(parts) {
    await this.#tail;
    if (this.#error) throw this.#error;
    await mkdir(dirname(this.#path), {recursive:true});
    if (this.#zip) await this.#zip.addChunks('har.har', parts);
    await replaceFile(this.#path, this.#zip ? this.#zip.output() : parts);
  }
}

function isoDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function nameValue(text) {
  const at = text.indexOf('=');
  return at < 0 ? {name:'', value:text.trim()} : {name:text.slice(0, at).trim(), value:text.slice(at + 1).trim()};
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

const headerValue = (headers, name) => headers.find(h => h.name.toLowerCase() === name)?.value;
const queryString = url => [...url.searchParams].map(([name, value]) => ({name, value}));

// Both ends of a phase must be known. -1 means "does not apply" in HAR.
function phase(start, end) {
  return start === -1 || end === -1 || !(end >= start) ? -1 : Math.trunc((end - start) * 1000) / 1000;
}

function socketHeaders(headers) {
  if (Array.isArray(headers)) return headers;
  return Object.entries(headers ?? {}).flatMap(([name, text]) => text.split('\n').map(value => ({name, value})));
}

function headerSize(headers) {
  return headers.reduce((size, {name, value}) => size + name.length + value.length + 4, 0);
}

class HarRecorder {
  #context;
  #page;
  #options;
  #matcher;
  #output;
  #full;
  #entries = [];
  #byRequest = new WeakMap();
  #pages = new Map();
  #work = new Map();
  #sockets = [];
  #captureFrames;
  #failure;

  constructor(context, options, page) {
    this.#context = context;
    this.#page = page;
    this.#options = options;
    this.#full = options.mode === 'full';
    this.#captureFrames = options.content !== 'omit' && !process.env.PLAYWRIGHT_HAR_NO_WEBSOCKET_FRAMES;
    const {urlFilter} = options;
    this.#matcher = typeof urlFilter === 'string' && urlFilter ? compileURLGlob(urlFilter, context._baseURL) : urlFilter;
    this.#output = new HarOutput(options.path, options.resourcesDir);
    for (const existing of context.pages()) this.#pageEntry(existing);
  }

  #track(page, promise) {
    const work = promise.catch(() => {}).finally(() => this.#work.delete(work));
    this.#work.set(work, page);
  }

  // Wait until nothing is left, including work added in the meantime.
  async settle(page) {
    for (;;) {
      const pending = [...this.#work].filter(([, owner]) => !page || owner === page).map(([work]) => work);
      if (!pending.length) return;
      await Promise.all(pending);
    }
  }

  // Network events arrive through the context, the others from their page.
  // A failure here belongs to the recording, not to the current command.
  event(name, value, page) {
    try {
      if (page) this.#pageEvent(name, value, page);
      else if (name === 'page') this.#pageEntry(value);
      else if (name === 'request') this.#request(value);
      else if (name === 'response') this.#response(value);
      else if (name === 'requestfinished') this.#finished(value);
      else if (name === 'requestfailed') this.#failed(value);
    } catch (error) { this.#failure ??= error; }
  }

  #pageEvent(name, value, page) {
    if (this.#page && page !== this.#page) return;
    if (name === 'domcontentloaded') this.#loaded(page, 'onContentLoad', 'domContentLoadedEventStart');
    else if (name === 'load') this.#loaded(page, 'onLoad', 'loadEventStart');
    else if (name === 'dialog') this.#interrupt(page);
    else if (name === 'websocket') this.#socket(page, value);
  }

  #pageEntry(page) {
    if (!this.#full || page._serviceWorker || (this.#page && page !== this.#page)) return;
    let state = this.#pages.get(page);
    if (!state) {
      const started = Date.now();
      state = {started, times:{}, dialog:Promise.withResolvers(), entry:{startedDateTime:isoDate(started), id:'page@' + page._id, title:'', pageTimings:{onContentLoad:-1, onLoad:-1}}};
      this.#pages.set(page, state);
    }
    return state.entry;
  }

  #interrupt(page) {
    const state = this.#pages.get(page);
    state?.dialog.resolve();
    if (state) state.dialog = Promise.withResolvers();
  }

  recoverTitle(page) {
    const state = this.#pages.get(page);
    if (state && !state.entry.title && !page._closing)
      this.#loaded(page, 'onLoad', 'loadEventStart');
  }

  #loaded(page, field, metric) {
    const state = this.#pages.get(page);
    // Script cannot run below an open dialog.
    if (!state || page._dialog) return;
    let timer;
    const expired = new Promise(resolve => { timer = setTimeout(resolve, PAGE_TIMEOUT); });
    // Creating a separate world could block on a dialog. This read never does.
    const read = page._rawEvaluate(page.mainFrame(), '({title:document.title,time:performance.timing.' + metric + '})', () => {
      if (page._closing || page.isClosed()) throw Error('Target page, context or browser has been closed');
    });
    this.#track(page, Promise.race([read, expired, state.dialog.promise]).then(result => {
      if (typeof result?.title === 'string') state.entry.title = result.title;
      if (Number.isFinite(result?.time) && result.time > 0) state.times[field] = result.time;
    }).finally(() => clearTimeout(timer)));
  }

  #entry(page, method, address, frame, started, resourceType) {
    if (this.#matcher && !matchesURL(this.#matcher, address)) return;
    if (!URL.canParse(address)) return;
    const url = new URL(address);
    const entry = {
      pageref:this.#pageEntry(page)?.id, startedDateTime:isoDate(started || Date.now()), time:-1,
      request:{method, url:url.href, httpVersion:'', cookies:[], headers:[], queryString:queryString(url), headersSize:-1, bodySize:-1},
      response:this.#emptyResponse(), cache:{}, timings:{send:-1, wait:-1, receive:-1},
      _frameref:frame ? 'frame@' + frame : undefined, _monotonicTime:performance.now(), _resourceType:resourceType,
    };
    this.#entries.push(entry);
    return entry;
  }

  #emptyResponse() {
    return {status:-1, statusText:'', httpVersion:'', cookies:[], headers:[], content:{size:-1, mimeType:'x-unknown'},
      headersSize:-1, bodySize:-1, redirectURL:'', _transferSize:this.#full ? -1 : undefined};
  }

  #requestHeaders(entry, headers) {
    entry.request.headers = headers.map(({name, value}) => ({name, value}));
    if (!this.#full) return;
    entry.request.cookies = headers.filter(h => h.name.toLowerCase() === 'cookie')
      .flatMap(h => h.value.split(';').map(nameValue));
  }

  #responseHeaders(entry, headers) {
    entry.response.headers = headers.map(({name, value}) => ({name, value}));
    if (this.#full) entry.response.cookies = headers.filter(h => h.name.toLowerCase() === 'set-cookie').map(h => parseCookie(h.value));
    entry.response.content.mimeType = headerValue(headers, 'content-type') ?? entry.response.content.mimeType;
  }

  #postData(request) {
    const body = request.postDataBuffer();
    if (!body) return undefined;
    const mimeType = request.headers()['content-type'] ?? 'application/octet-stream';
    const result = {mimeType, text:'', params:[]};
    if (this.#options.content === 'embed' && mimeType !== 'application/octet-stream') result.text = body.toString();
    if (this.#options.content === 'attach') result._file = this.#output.attach(body, mimeType);
    if (mimeType === 'application/x-www-form-urlencoded')
      result.params = [...new URLSearchParams(body.toString())].map(([name, value]) => ({name, value}));
    return result;
  }

  #request(request) {
    if (this.#page && request._page !== this.#page) return;
    // Firefox reports the start time together with the response.
    const entry = this.#entry(request._page, request.method(), request.url(), request._frameId, request._timing.startTime, request.resourceType());
    const from = request.redirectedFrom();
    if (from && this.#byRequest.has(from)) this.#byRequest.get(from).response.redirectURL = request.url();
    if (!entry) return;
    this.#byRequest.set(request, entry);
    this.#requestHeaders(entry, request._fields);
    this.#requestBody(entry, request);
  }

  #requestBody(entry, request) {
    entry.request.postData = this.#postData(request);
    if (this.#full) entry.request.bodySize = request.postDataBuffer()?.length ?? 0;
  }

  // A route can change the request after its event. Record what was sent.
  #sent(entry, request) {
    const url = new URL(request.url());
    entry.request.method = request.method();
    entry.request.url = url.href;
    entry.request.queryString = queryString(url);
    this.#requestBody(entry, request);
    this.#requestHeaders(entry, request._overrides ?? request._requestFields ?? request._fields);
    if (request._routed) entry['_was' + request._routed] = true;
  }

  #response(response) {
    const request = response.request();
    const entry = this.#byRequest.get(request);
    if (!entry) return;
    const {redirectURL} = entry.response;
    entry.response = {...this.#emptyResponse(), status:response.status(), statusText:response.statusText(), redirectURL};
    this.#sent(entry, request);
    this.#responseHeaders(entry, response._raw());
    if (!this.#full) return;
    const timing = request.timing();
    const page = this.#pages.get(request._page);
    if (timing.startTime > 0) {
      if (request._page._driver.engine === 'firefox') entry.startedDateTime = isoDate(timing.startTime) ?? entry.startedDateTime;
      if (page && page.started > timing.startTime) {
        page.started = timing.startTime;
        page.entry.startedDateTime = isoDate(timing.startTime);
      }
    }
    this.#timings(entry, timing);
  }

  // The driver does not separate sending from waiting. "wait" includes both.
  #timings(entry, timing) {
    entry.timings = {
      dns:phase(timing.domainLookupStart, timing.domainLookupEnd), connect:phase(timing.connectStart, timing.connectEnd),
      ssl:phase(timing.secureConnectionStart, timing.connectEnd), send:-1,
      wait:phase(timing.requestStart, timing.responseStart), receive:phase(timing.responseStart, timing.responseEnd),
    };
    const {dns, connect, ssl, wait, receive} = entry.timings;
    entry.time = [dns, connect, ssl, wait, receive].reduce((sum, value) => value > 0 ? sum + value : sum, 0);
  }

  #finished(request) {
    const entry = this.#byRequest.get(request);
    const response = request.existingResponse();
    if (!entry || !response) return;
    if (this.#full) this.#timings(entry, request.timing());
    const record = (value, use) => this.#track(request._page, Promise.resolve(value).then(use));
    record(request._raw(), headers => {
      this.#requestHeaders(entry, headers);
      this.#responseHeaders(entry, response._raw());
    });
    record(response.httpVersion(), version => { if (version) entry.request.httpVersion = entry.response.httpVersion = version; });
    const body = response.internalBody().then(body => {
      this.#content(entry.response.content, body);
      return body;
    });
    record(body, () => {});
    if (!this.#full) return;
    record(response.serverAddr(), address => {
      if (address?.ipAddress) entry.serverIPAddress = address.ipAddress;
      if (address?.port) entry._serverPort = address.port;
    });
    record(response.securityDetails(), details => {
      const {protocol, subjectName, issuer, validFrom, validTo} = details ?? {};
      entry._securityDetails = {protocol, subjectName, issuer, validFrom, validTo};
    });
    record(request.sizes(), async sizes => {
      const end = request._end;
      entry.request.headersSize = sizes.requestHeadersSize;
      entry.response.headersSize = sizes.responseHeadersSize;
      const known = end.encodedDataLength ?? end.encodedBodySize ?? end.encodedBodyLength ?? end.metrics?.responseBodyBytesReceived ??
        headerValue(response._raw(), 'content-length');
      if (known === undefined || !(sizes.responseBodySize >= 0)) return;
      entry.response.bodySize = sizes.responseBodySize;
      entry.response._transferSize = end.transferSize ?? end.encodedDataLength ?? sizes.responseHeadersSize + sizes.responseBodySize;
      const {length} = await body;
      entry.response.content.compression = Math.max(0, length - sizes.responseBodySize);
    });
  }

  #content(content, body) {
    if (this.#full) content.size = body.length;
    if (this.#options.content === 'attach') content._file = this.#output.attach(body, content.mimeType);
    if (this.#options.content !== 'embed') return;
    // Servers send binary files with a textual type as well.
    const text = textual.test(content.mimeType) && isUtf8(body);
    content.text = body.toString(text ? 'utf8' : 'base64');
    if (!text) content.encoding = 'base64';
  }

  #failed(request) {
    const entry = this.#byRequest.get(request);
    if (!entry) return;
    entry.response._failureText = request.failure()?.errorText;
    if (this.#full && entry.time === -1) entry.time = performance.now() - entry._monotonicTime;
    this.#sent(entry, request);
  }

  #socket(page, socket) {
    const entry = this.#entry(page, 'GET', socket.url(), page.mainFrame()._id, 0, 'websocket');
    if (!entry) return;
    const messages = [];
    let baseline = page._driver.engine === 'firefox' ? 0 : undefined;
    let first = Infinity, last = -Infinity;
    const record = ({type, data, error, timestamp, opcode, payload}) => {
      if (type === 'handshake') {
        const {request, response} = data;
        const wallTime = data.wallTime ?? data.walltime;
        if (Number.isFinite(wallTime) && Number.isFinite(data.timestamp)) {
          baseline = (wallTime - data.timestamp) * 1000;
          entry.startedDateTime = isoDate(wallTime * 1000);
        }
        if (request) {
          const headers = socketHeaders(request.headers);
          this.#requestHeaders(entry, headers);
          if (this.#full) entry.request.headersSize = ('GET ' + new URL(entry.request.url).pathname + ' HTTP/1.1\r\n').length + headerSize(headers);
        }
        if (response) {
          const {status, statusText = ''} = response;
          const headers = socketHeaders(response.headers);
          Object.assign(entry.response, {status, statusText});
          this.#responseHeaders(entry, headers);
          if (this.#full) {
            entry.response.headersSize = ('HTTP/1.1 ' + status + ' ' + statusText + '\r\n\r\n').length + headerSize(headers);
            entry.response._transferSize = Math.max(0, entry.response._transferSize) + entry.response.headersSize;
          }
        }
      } else if (type === 'framesent' || type === 'framereceived') {
        // CDP and Inspector use monotonic seconds. Juggler provides epoch seconds.
        const time = baseline !== undefined && Number.isFinite(timestamp) ? baseline + timestamp * 1000 : Date.now();
        first = Math.min(first, time);
        last = Math.max(last, time);
        entry.time = last - first;
        if (this.#captureFrames) messages.push({type:type === 'framesent' ? 'send' : 'receive', time, opcode, data:payload});
        if (this.#full && type === 'framereceived') {
          const length = Buffer.byteLength(payload, opcode === 2 ? 'base64' : 'utf8');
          // Playwright's HAR estimate includes the mask and extended length fields.
          const overhead = 6 + (length < 126 ? 0 : length < 65536 ? 2 : 8);
          entry.response._transferSize = Math.max(0, entry.response._transferSize) + length + overhead;
        }
      } else if (type === 'socketerror') entry.response._failureText = error;
    };
    const observe = event => {
      try { record(event); }
      catch (error) { this.#failure ??= error; }
    };
    socket._recorders.add(observe);
    this.#sockets.push({entry, messages, observers:socket._recorders, observe});
  }

  * #document() {
    const browser = this.#context._browser;
    yield '{"log":{"version":"1.2","creator":' +
      JSON.stringify({name:'Playwright', version:PLAYWRIGHT_VERSION, comment:'Recorded by Bloodwright'}) +
      ',"browser":' + JSON.stringify({name:browser.browserType().name(), version:browser.version()});
    if (this.#pages.size) yield ',"pages":' + JSON.stringify([...this.#pages.values()].map(({entry, started, times}) => {
      for (const [name, time] of Object.entries(times)) entry.pageTimings[name] = Math.max(0, time - started);
      return entry;
    }));
    yield ',"entries":[';
    for (const [i, entry] of this.#entries.entries()) yield (i ? ',' : '') + JSON.stringify(entry);
    yield ']}}\n';
  }

  async save() {
    for (const {observers, observe} of this.#sockets) observers.delete(observe);
    if (this.#failure) throw this.#failure;
    for (const {entry, messages} of this.#sockets) {
      if (!messages.length) continue;
      if (this.#options.content === 'embed') entry._webSocketMessages = messages;
      if (this.#options.content === 'attach')
        entry.response.content._file = this.#output.attach(Buffer.from(messages.map(m => JSON.stringify(m) + '\n').join('')), 'application/jsonl');
    }
    await this.#output.save(this.#document());
  }
}

// Observe events without adding public listeners.
function observe(target, page) {
  const emit = target._emit;
  target._emit = (name, value) => {
    const context = page?._context ?? target;
    for (const recorder of context._hars) recorder.event(name, value, page);
    return emit(name, value);
  };
}

export function recordHar(context, options, page, resourcesDir) {
  const recorder = new HarRecorder(context, {...checkRecordHar(options), resourcesDir}, page);
  if (!context._hars) {
    context._hars = new Set();
    // Events must arrive even if the caller never listens or waits.
    context._watchTargets = true;
    observe(context);
    for (const existing of context._pages) observeHarPage(existing);
  }
  context._hars.add(recorder);
  return recorder;
}

// Save one recording while the context stays open. It keeps receiving events
// until its pending work is done. Closing the context may save it first.
export async function stopHarRecording(context, recorder) {
  const pages = [...context._pages];
  const open = pages.find(page => !page._closing && !page._crashed);
  if (context._hars.has(recorder))
    await unlessBlocked(pages, Promise.resolve(open && drain(context, open)).then(() => recorder.settle()));
  if (context._hars.delete(recorder)) await recorder.save();
  else await context._harSaved;
}

export function observeHarPage(page) {
  observe(page, page);
  page._listen();
}

// A paused request or an open dialog can hold up the driver until the page
// closes. Give up the missing details then instead of blocking the close.
async function unlessBlocked(pages, work) {
  let timer, since;
  const blocked = new Promise(resolve => {
    timer = setInterval(() => {
      if (!pages.some(page => page._dialog || page._routeCancellations.size)) since = undefined;
      else if (performance.now() - (since ??= performance.now()) >= 1000) resolve();
    }, 50);
  });
  try { await Promise.race([work, blocked]); }
  finally { clearInterval(timer); }
}

const settle = (context, page) => Promise.all([...context._hars].map(recorder => recorder.settle(page)));

export function settleHarPage(page) { return unlessBlocked([page], settle(page._context, page)); }

// Collect what the browser has already reported.
async function drain(context, page) {
  const driver = context._driver;
  try {
    await driver.run(() => driver.send('browser.version'));
    const end = performance.now() + 1000;
    while (await page._readFrameEvents() === 'more' && performance.now() < end);
  } catch { /* Keep the recorded part if the browser is gone. */ }
}

// Resolves to the first error. The context has to be closed in any case.
async function save(context) {
  const pages = [...context._pages];
  const open = pages.find(page => !page._closing && !page._crashed);
  // Release modal dialogs before queuing reads that WebKit cannot service
  // while a dialog is open. The dialog may have interrupted the load read.
  const interrupted = pages.filter(page => page._dialog && !page._closing);
  for (const page of interrupted) page._dialog._close()?.catch(() => {});
  await unlessBlocked(pages, Promise.resolve(open && drain(context, open)).then(() => {
    for (const page of interrupted)
      for (const recorder of context._hars) recorder.recoverTitle(page);
    return settle(context);
  }));
  const recorders = [...context._hars];
  context._hars.clear();
  const results = await Promise.allSettled(recorders.map(recorder => recorder.save()));
  return results.find(result => result.status === 'rejected')?.reason;
}

export function saveHars(context) {
  if (context._harSaved) return context._harSaved;
  if (!context._hars?.size || context.isClosed()) return undefined;
  return context._harSaved = save(context).finally(() => { context._harSaved = undefined; });
}
