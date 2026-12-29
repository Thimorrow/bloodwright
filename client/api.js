import { File } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { ReadStream, readFileSync } from 'node:fs';
import { arch, release } from 'node:os';
import { basename, extname } from 'node:path';
import { createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { inspect, promisify } from 'node:util';
import { brotliDecompress } from 'node:zlib';
import { APIRequestTracing } from './api-har.js';
import { hooks } from './instrumentation.js';
import { BrowserCookies, cookieChanges, CookieJar, loadStorageState } from './api-cookies.js';
import { acquirePool } from './api-worker.js';
import { normalizeProxySettings } from './proxy.js';

const DEFAULT_API_DRIVER = fileURLToPath(new URL('../api/api', import.meta.url));
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 20;

// The Playwright release this client is compatible with.
export const PLAYWRIGHT_VERSION = '1.66.1';
const CLOSED_MESSAGE = 'Target page, context or browser has been closed';
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const unbrotli = promisify(brotliDecompress);

function hasHeaderCI(headers, targetName) {
  const needle = targetName.toLowerCase();
  return headers.some(h => h.name.toLowerCase() === needle);
}

function normalizeHeaders(headers) {
  if (headers === undefined)
    return [];
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers))
    throw new TypeError('headers must be a plain object');
  const out = [];
  for (const [name, raw] of Object.entries(headers)) {
    if (raw === undefined)
      continue;
    const value = String(raw);
    if (!name || /[\r\n\0]/.test(name) || /[\r\n\0]/.test(value))
      throw new TypeError(`Invalid header: ${name}`);
    if (/[^\t\x20-\x7e\x80-\xff]/.test(value))
      throw new TypeError(`Invalid header: Invalid character in header content [${JSON.stringify(name)}]`);
    out.push({ name, value });
  }
  return out;
}

function normalizeParams(params) {
  if (params === undefined)
    return [];
  if (params instanceof URLSearchParams)
    return [...params.entries()].map(([name, value]) => ({ name, value }));
  if (typeof params === 'string') {
    const cleaned = params.startsWith('?') ? params.slice(1) : params;
    return [...new URLSearchParams(cleaned).entries()].map(([name, value]) => ({ name, value }));
  }
  if (params === null || typeof params !== 'object' || Array.isArray(params))
    throw new TypeError('params must be an object, URLSearchParams, or string');
  const out = [];
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined)
      continue;
    if (Array.isArray(value)) {
      for (const item of value)
        out.push({ name, value: String(item) });
    } else {
      out.push({ name, value: String(value) });
    }
  }
  return out;
}

export const MULTIPART_MIME_TYPES = {
  '.avif': 'image/avif',
  '.cjs': 'text/javascript',
  '.css': 'text/css',
  '.csv': 'text/csv',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.htm': 'text/html',
  '.html': 'text/html',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.mjs': 'text/javascript',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tar': 'application/x-tar',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

function escapeMultipartParam(value) {
  return value.replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/"/g, '%22');
}

function multipartBuffer(value) {
  if (value instanceof Uint8Array)
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer)
    return Buffer.from(value);
}

async function readMultipartStream(stream, field) {
  const chunks = [];
  try {
    if (stream.readableEnded)
      throw new Error('ReadStream has already ended');
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk))
        throw new TypeError('ReadStream must be opened without a text encoding');
      chunks.push(chunk);
    }
  } catch (error) {
    const failure = new Error(`Could not read ${field}: ${error.message}`, { cause: error });
    if (error.code !== undefined)
      failure.code = error.code;
    throw failure;
  }
  const path = Buffer.isBuffer(stream.path) ? stream.path.toString('utf8') : stream.path;
  return { name: path ? basename(path) : 'blob', buffer: Buffer.concat(chunks) };
}

async function multipartFile(value, field, streams) {
  if (value instanceof File)
    return { name: value.name, mimeType: value.type, buffer: Buffer.from(await value.arrayBuffer()) };
  if (value instanceof ReadStream) {
    if (!streams.has(value))
      streams.set(value, readMultipartStream(value, field));
    return streams.get(value);
  }

  const bytes = multipartBuffer(value);
  if (bytes)
    return { name: 'blob', buffer: bytes };
  if (value && typeof value === 'object' && 'buffer' in value) {
    const { name = 'blob', mimeType, buffer } = value;
    if (typeof name !== 'string')
      throw new TypeError(`${field}.name must be a string`);
    const fileBytes = typeof buffer === 'string' ? Buffer.from(buffer) : multipartBuffer(buffer);
    if (!fileBytes)
      throw new TypeError(`${field}.buffer must be a Buffer, Uint8Array, ArrayBuffer, or string`);
    return { name, mimeType, buffer: fileBytes };
  }
  throw new TypeError(`${field} must be a string, number, boolean, File, fs.ReadStream, binary buffer, or file payload`);
}

async function encodeMultipart(multipart, request) {
  const isFormData = globalThis.FormData && multipart instanceof FormData;
  if (!isFormData && !isBodyRecord(multipart))
    throw new TypeError('multipart must be a plain object or FormData');
  const entries = isFormData ? [...multipart] : Object.entries(multipart);
  // The same format and length as browsers use, with 96 random bits.
  const boundary = '----WebKitFormBoundary' + randomBytes(12).toString('base64url');
  const streams = new Map();
  request.stopBody = () => { for (const stream of streams.keys()) stream.destroy(); };
  try {
    const parts = await Promise.all(entries.map(async ([name, value]) => {
      if (value === undefined)
        return [];
      const field = `multipart[${JSON.stringify(name)}]`;
      if (name.includes('\0'))
        throw new TypeError(`${field} has an invalid field name`);
      const param = escapeMultipartParam(name.replace(/\r\n|\r|\n/g, '\r\n'));
      const disposition = `--${boundary}\r\ncontent-disposition: form-data; name="${param}"`;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
        return [Buffer.from(`${disposition}\r\n\r\n${value}\r\n`)];

      const file = await multipartFile(value, field, streams);
      if (file.name.includes('\0'))
        throw new TypeError(`${field} has an invalid filename`);
      if (file.mimeType !== undefined && (typeof file.mimeType !== 'string' || /[^\t\x20-\x7e]/.test(file.mimeType)))
        throw new TypeError(`${field} has an invalid MIME type`);
      const mimeType = file.mimeType || MULTIPART_MIME_TYPES[extname(file.name).toLowerCase()] || 'application/octet-stream';
      return [
        Buffer.from(`${disposition}; filename="${escapeMultipartParam(file.name)}"\r\ncontent-type: ${mimeType}\r\n\r\n`),
        file.buffer,
        Buffer.from('\r\n'),
      ];
    }));
    return {
      body: Buffer.concat([...parts.flat(), Buffer.from(`--${boundary}--\r\n`)]),
      contentType: `multipart/form-data; boundary=${boundary}`,
    };
  } catch (error) {
    request.stopBody();
    throw error;
  } finally {
    request.stopBody = undefined;
  }
}

function isBodyRecord(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

function encodeForm(form) {
  if (form instanceof URLSearchParams)
    return form.toString();
  const params = new URLSearchParams();
  if (globalThis.FormData && form instanceof FormData) {
    for (const [name, value] of form) {
      if (typeof value !== 'string')
        throw new TypeError(`Expected string for options.form[${JSON.stringify(name)}], found File. Please use options.multipart instead.`);
      params.append(name, value);
    }
  } else if (isBodyRecord(form)) {
    for (const [name, value] of Object.entries(form)) {
      if (value !== undefined)
        params.append(name, String(value));
    }
  } else {
    throw new TypeError('form must be a plain object, URLSearchParams, or FormData');
  }
  return params.toString();
}

function isJSONRequest(headers) {
  const type = headers.findLast(h => h.name.toLowerCase() === 'content-type')?.value ?? '';
  return type.split(';')[0].trim().toLowerCase() === 'application/json';
}

function isJSON(text) {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

async function encodeRequestBody(options, headers, request) {
  const { data, form, multipart } = options;
  const specified = [data !== undefined, form !== undefined, multipart !== undefined].filter(Boolean).length;
  if (specified > 1)
    throw new TypeError('Only one of "data", "form", or "multipart" may be specified');
  if (specified === 0)
    return { hasBody: false, bodyBase64: '' };

  if (form !== undefined) {
    return {
      hasBody: true,
      bodyBase64: Buffer.from(encodeForm(form)).toString('base64'),
      defaultContentType: 'application/x-www-form-urlencoded',
    };
  }

  if (multipart !== undefined) {
    const { body, contentType } = await encodeMultipart(multipart, request);
    return { hasBody: true, bodyBase64: body.toString('base64'), defaultContentType: contentType };
  }

  if (data instanceof Buffer) {
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'application/octet-stream' });
    return { hasBody: true, bodyBase64: data.toString('base64') };
  }
  if (data instanceof ArrayBuffer) {
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'application/octet-stream' });
    return { hasBody: true, bodyBase64: Buffer.from(data).toString('base64') };
  }
  if (ArrayBuffer.isView(data)) {
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'application/octet-stream' });
    const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return { hasBody: true, bodyBase64: buf.toString('base64') };
  }
  if (typeof data === 'string') {
    // With an explicit JSON type, keep serialized JSON and quote anything else.
    if (isJSONRequest(headers))
      return { hasBody: true, bodyBase64: Buffer.from(isJSON(data) ? data : JSON.stringify(data)).toString('base64') };
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'text/plain' });
    return { hasBody: true, bodyBase64: Buffer.from(data, 'utf8').toString('base64') };
  }
  if (!['object', 'number', 'boolean'].includes(typeof data))
    throw new TypeError(`Unexpected 'data' type: ${typeof data}`);
  if (!hasHeaderCI(headers, 'content-type'))
    headers.push({ name: 'Content-Type', value: 'application/json' });
  const jsonText = JSON.stringify(data);
  if (jsonText === undefined)
    throw new TypeError(`Unexpected 'data' type: not JSON-serializable`);
  return { hasBody: true, bodyBase64: Buffer.from(jsonText, 'utf8').toString('base64') };
}

function validateNonNegativeInt(name, value) {
  if (value === undefined)
    return undefined;
  if (typeof value === 'number' && value < 0)
    throw new TypeError(`'${name}' must be greater than or equal to '0'`);
  if (typeof value !== 'number' || !Number.isInteger(value))
    throw new TypeError(`${name} must be a non-negative integer`);
  return value;
}

function normalizeCredentials(input) {
  if (input === undefined || input === null) return [];
  return [input].flat().map(({ username = '', password = '', origin = '', send = '' }) => {
    if (!['', 'always', 'unauthorized'].includes(send))
      throw new TypeError(`httpCredentials.send must be 'always' or 'unauthorized'`);
    return { username, password, send, origin: origin && new URL(origin).origin };
  });
}

let ownUserAgent;
function defaultUserAgent() {
  return ownUserAgent ??= computeUserAgent();
}

export function computeUserAgent() {
  let system = 'unknown unknown';
  try {
    if (process.platform === 'linux') {
      const fields = Object.fromEntries(readFileSync('/etc/os-release', 'utf8').split('\n')
          .map(line => line.match(/^(\w+)="?(.*?)"?$/)?.slice(1)).filter(Boolean));
      system = `${fields.ID || 'linux'} ${fields.VERSION_ID || 'unknown'}`;
    } else if (process.platform === 'darwin') {
      const version = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
      system = `macOS ${version.trim().split('.').slice(0, 2).join('.')}`;
    } else if (process.platform === 'win32') {
      system = `windows ${release().split('.').slice(0, 2).join('.')}`;
    }
  } catch { /* The system name is informational. */ }
  const node = process.versions.node.split('.').slice(0, 2).join('.');
  return `Playwright/${PLAYWRIGHT_VERSION} (${arch()}; ${system}) node/${node}${process.env.CI ? ' CI/1' : ''}`;
}

// The driver decodes gzip and deflate. Blood has no Brotli decoder.
async function decodeBrotli(result) {
  const encoding = result.headers.findLast(h => h.name.toLowerCase() === 'content-encoding')?.value;
  if (!result.bodyBase64 || encoding?.trim().toLowerCase() !== 'br') return;
  try {
    const body = await unbrotli(Buffer.from(result.bodyBase64, 'base64'), { maxOutputLength: MAX_BODY_BYTES });
    result.bodyBase64 = body.toString('base64');
  } catch (error) {
    throw new Error(`fetch: failed to decompress 'br' encoding: ${error.message}`, { cause: error });
  }
}

function parseSecurityDetails(tls) {
  if (!tls?.certificates) return null;
  const certificate = new X509Certificate(tls.certificates);
  const { subject, issuer } = certificate.toLegacyObject();
  const commonName = name => [name?.CN].flat()[0];
  const seconds = date => Math.floor(Date.parse(date) / 1000);
  return {
    issuer: commonName(issuer), protocol: tls.protocol, subjectName: commonName(subject),
    validFrom: seconds(certificate.validFrom), validTo: seconds(certificate.validTo),
  };
}

export class APIResponse {
  #url;
  #status;
  #statusText;
  #headersArray;
  #headers;
  #serverAddr;
  #responseBodies;
  #bodyId = Symbol();
  #timing;
  #tls;

  constructor({ url, status, statusText, headers, bodyBase64, timing, tls, serverAddr }, responseBodies = new Map()) {
    this.#timing = timing;
    this.#tls = tls;
    this.#url = url;
    this.#status = status;
    this.#statusText = statusText;
    this.#headersArray = headers.map(h => ({ name: h.name, value: h.value }));
    const map = Object.create(null);
    for (const h of this.#headersArray) {
      const name = h.name.toLowerCase();
      if (map[name] === undefined) {
        map[name] = h.value;
      } else {
        const sep = name === 'set-cookie' ? '\n' : ', ';
        map[name] = map[name] + sep + h.value;
      }
    }
    this.#headers = map;
    this.#serverAddr = serverAddr ? { ...serverAddr } : null;
    this.#responseBodies = responseBodies;
    responseBodies.set(this.#bodyId, Buffer.from(bodyBase64 ?? '', 'base64'));
  }

  url() { return this.#url; }
  status() { return this.#status; }
  statusText() { return this.#statusText; }
  ok() { return this.#status >= 200 && this.#status <= 299; }
  headers() { return { ...this.#headers }; }
  /** Milliseconds of the final hop, relative to startTime. */
  timing() { return { ...this.#timing }; }
  /** Certificate and protocol of an HTTPS response, or null for HTTP. */
  async securityDetails() { return parseSecurityDetails(this.#tls); }
  headersArray() { return this.#headersArray.map(h => ({ name: h.name, value: h.value })); }

  async serverAddr() {
    return this.#serverAddr && { ...this.#serverAddr };
  }

  async body() {
    const body = this.#responseBodies.get(this.#bodyId);
    if (!body)
      throw new Error('Response has been disposed');
    return Buffer.from(body);
  }

  async text() {
    return (await this.body()).toString('utf8');
  }

  async json() {
    return JSON.parse(await this.text());
  }

  async dispose() {
    this.#responseBodies.delete(this.#bodyId);
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }

  [inspect.custom]() {
    return this.toString();
  }

  toString() {
    const lines = [`APIResponse: ${this.#status} ${this.#statusText}`];
    for (const h of this.#headersArray)
      lines.push(`  ${h.name}: ${h.value}`);
    return lines.join('\n');
  }

  [inspect.custom]() { return this.toString(); }
}

export class APIRequestContext {
  #pool;
  #session;
  #active = new Set();
  #closed;
  #responseBodies = new Map();
  #disposePromise;
  #tracing;

  // A session supplies request defaults and owns the cookies. The driver gets
  // a copy of both for each request.
  constructor(pool, session) {
    this.#pool = pool;
    this.#session = session;
    this.#tracing = new APIRequestTracing(() => session.defaults(), PLAYWRIGHT_VERSION);
  }

  get tracing() { return this.#tracing; }

  #assertOpen() {
    const reason = this.#closed ?? this.#session.closed?.();
    if (reason !== undefined) throw new Error(reason);
  }

  fetch(urlOrRequest, options = {}) { return this.#fetch(urlOrRequest, options, 'fetch'); }

  async #fetch(urlOrRequest, options, apiName) {
    const signal = options?.signal;
    const abortError = started => {
      const reason = signal.reason;
      const message = started && (typeof reason === 'string' || reason instanceof Error) ?
        (typeof reason === 'string' ? reason : reason.message) : 'The operation was aborted';
      return Object.assign(Error('apiRequestContext.' + apiName + ': ' + message, {cause:reason}), {name:'AbortError'});
    };
    if (signal?.aborted) throw abortError(false);
    this.#assertOpen();
    if (options === null || typeof options !== 'object')
      throw new TypeError('options must be an object');
    let url;
    let method;
    if (typeof urlOrRequest === 'string') {
      url = urlOrRequest;
      method = options.method || 'GET';
    } else if (urlOrRequest && typeof urlOrRequest === 'object' && typeof urlOrRequest.url === 'function') {
      url = urlOrRequest.url();
      method = options.method || (typeof urlOrRequest.method === 'function' ? urlOrRequest.method() : 'GET');
    } else {
      throw new TypeError('url must be a string or Request');
    }
    if (typeof method !== 'string' || !method.trim())
      throw new TypeError('method must be a non-empty string');

    const headers = normalizeHeaders(options.headers);
    const params = normalizeParams(options.params);
    const lookup = options.__testHookLookup;
    const payload = {
      url,
      method,
      headers,
      params,
      timeout: validateNonNegativeInt('timeout', options.timeout),
      maxRedirects: validateNonNegativeInt('maxRedirects', options.maxRedirects),
      failOnStatusCode: options.failOnStatusCode,
      ignoreHTTPSErrors: options.ignoreHTTPSErrors,
      maxRetries: validateNonNegativeInt('maxRetries', options.maxRetries) ?? 0,
      lookup: lookup !== undefined,
    };

    const aborted = Promise.withResolvers();
    const request = {
      abort(error) {
        if (this.error) return;
        this.error = error;
        aborted.reject(error);
        this.stopBody?.();
        this.worker?.abort(error);
      },
      check() { if (this.error) throw this.error; },
    };
    const cancel = () => request.abort(abortError(true));
    const finishTrace = this.#tracing._beginRequest(method, url);
    this.#active.add(request);
    try {
      this.#assertOpen();
      signal?.addEventListener('abort', cancel, {once:true});
      if (signal?.aborted) throw abortError(false);
      const execute = async () => {
        Object.assign(payload, await encodeRequestBody(options, headers, request));
        request.check();
        return this.#run(payload, lookup, request);
      };
      const result = await Promise.race([execute(), aborted.promise]);
      finishTrace?.();
      return result;
    } catch (error) {
      finishTrace?.(error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
      this.#active.delete(request);
    }
  }

  async #run(payload, lookup, request) {
    const defaults = await this.#session.defaults();
    const cookies = await this.#session.jar.cookies();
    this.#assertOpen();
    request.check();
    const worker = await this.#pool.lease();
    try {
      // Cancellation while queued must not kill the next available worker.
      request.check();
      request.worker = worker;
      this.#assertOpen();
      const har = this.#tracing.recorder;
      // A recording sends the extra headers with each hop, so that a redirect can drop them.
      const context = await worker.send('newContext', { payload: JSON.stringify({
        ...defaults, ...har && { extraHTTPHeaders: [] }, storageState: { cookies, origins: [] },
      }) });
      let result, failure;
      try {
        result = har ? await har.fetch({ worker, context, payload, defaults, lookup, decode: decodeBrotli })
          : await worker.send('fetch', { context, payload: JSON.stringify(payload), lookup });
      } catch (error) {
        if (worker.failed) throw error;
        failure = error;
      }
      // Redirects can set cookies before a later hop fails.
      const { cookies: after } = await worker.send('storageState', { context });
      await worker.send('disposeContext', { context });
      this.#assertOpen();
      request.check();
      await this.#session.jar.apply(cookieChanges(cookies, after));
      if (failure) throw failure;
      await decodeBrotli(result);
      this.#assertOpen();
      request.check();
      return new APIResponse(result, this.#responseBodies);
    } finally {
      request.worker = undefined;
      await this.#pool.release(worker);
    }
  }

  get(url, options = {}) { return this.#fetch(url, { ...options, method: 'GET' }, 'get'); }
  post(url, options = {}) { return this.#fetch(url, { ...options, method: 'POST' }, 'post'); }
  put(url, options = {}) { return this.#fetch(url, { ...options, method: 'PUT' }, 'put'); }
  patch(url, options = {}) { return this.#fetch(url, { ...options, method: 'PATCH' }, 'patch'); }
  delete(url, options = {}) { return this.#fetch(url, { ...options, method: 'DELETE' }, 'delete'); }
  head(url, options = {}) { return this.#fetch(url, { ...options, method: 'HEAD' }, 'head'); }

  async cookies(urls) {
    this.#assertOpen();
    return this.#session.jar.cookies(urls);
  }

  async addCookies(cookies) {
    this.#assertOpen();
    await this.#session.jar.addCookies(cookies);
  }

  async clearCookies(options) {
    this.#assertOpen();
    await this.#session.jar.clearCookies(options);
  }

  async storageState(options) {
    this.#assertOpen();
    return this.#session.jar.storageState(options ?? undefined);
  }

  // Older names of addCookies() and clearCookies().
  _addCookies(cookies) { return this.addCookies(cookies); }
  _clearCookies() { return this.clearCookies(); }

  // Stop requests in flight. A browser context calls this when it closes.
  _abort(reason) {
    this.#responseBodies.clear();
    this.#closed ??= reason && reason !== 'Request context disposed.' ? reason : `${CLOSED_MESSAGE} (APIRequestContext is disposed)`;
    for (const request of this.#active) request.abort(new Error(reason));
  }

  dispose({ reason } = {}) {
    if (!this.#disposePromise) {
      const saved = hooks.requestDisposing?.(this);
      this._abort(reason ?? 'Request context disposed.');
      this.#disposePromise = saved ? saved.then(() => this.#pool.releaseRef()) : this.#pool.releaseRef();
    }
    return this.#disposePromise;
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}

// Playwright's input rules for clientCertificates.
function validateClientCertificates(certificates) {
  for (const {origin, certPath, cert = certPath, keyPath, key = keyPath, pfxPath, pfx = pfxPath, passphrase} of certificates ?? []) {
    if (!origin) throw new Error('clientCertificates.origin is required');
    if (!cert && !key && !passphrase && !pfx) throw new Error('None of cert, key, passphrase or pfx is specified');
    if (cert && !key) throw new Error('cert is specified without key');
    if (!cert && key) throw new Error('key is specified without cert');
    if (pfx && (cert || key)) throw new Error('pfx is specified together with cert, key or passphrase');
  }
}

function normalizeCertOrigin(origin) {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
}

function readCertBytes(content, filePath, field) {
  if (content !== undefined) {
    if (typeof content === 'string')
      return Buffer.from(content);
    if (content instanceof Uint8Array)
      return Buffer.from(content.buffer, content.byteOffset, content.byteLength);
    if (content instanceof ArrayBuffer)
      return Buffer.from(content);
    throw new TypeError(`${field} must be a Buffer, Uint8Array, ArrayBuffer, or string`);
  }
  if (filePath !== undefined)
    return readFileSync(filePath);
  return undefined;
}

/** OpenSSL's message, or Playwright's explanation for retired algorithms. */
export function tlsCertificateError(error) {
  if (error?.message !== 'unsupported' && error?.code !== 'ERR_CRYPTO_UNSUPPORTED_OPERATION') return error.message;
  return [
    'Unsupported TLS certificate.',
    'Most likely, the security algorithm of the given certificate was deprecated by OpenSSL.',
    'For more details, see https://github.com/openssl/openssl/blob/master/README-PROVIDERS.md#the-legacy-provider',
    'You could probably modernize the certificate by following the steps at https://github.com/nodejs/node/issues/40672#issuecomment-1243648223',
  ].join('\n');
}

function detectUnsupportedTlsCertificate({ cert, key, pfx, passphrase }) {
  if (!pfx && !(cert && key)) return '';
  try {
    createSecureContext({
      ...(pfx ? { pfx } : { cert, key }),
      ...(passphrase !== undefined ? { passphrase } : {}),
    });
    return '';
  } catch (error) {
    const message = tlsCertificateError(error);
    return message === error.message ? '' : message;
  }
}

// Keep client key material out of browser settings and context logs.
const requestCertificates = new WeakMap();
export function contextRequestCertificates(certificates) {
  const prepared = prepareClientCertificates(certificates);
  return context => { if (prepared.length) requestCertificates.set(context, prepared); };
}

/** Check the option and read its files, once per browser context. */
export function loadClientCertificates(certificates) {
  validateClientCertificates(certificates);
  return (certificates ?? []).map(({origin, certPath, cert, keyPath, key, pfxPath, pfx, passphrase}) => ({
    origin, passphrase,
    cert: readCertBytes(cert, certPath, 'clientCertificates.cert'),
    key: readCertBytes(key, keyPath, 'clientCertificates.key'),
    pfx: readCertBytes(pfx, pfxPath, 'clientCertificates.pfx'),
  }));
}

function prepareClientCertificates(certificates) {
  validateClientCertificates(certificates);
  if (!certificates?.length) return [];
  return certificates.map(({ origin, certPath, cert, keyPath, key, pfxPath, pfx, passphrase }) => {
    const certBuf = readCertBytes(cert, certPath, 'clientCertificates.cert');
    const keyBuf = readCertBytes(key, keyPath, 'clientCertificates.key');
    const pfxBuf = readCertBytes(pfx, pfxPath, 'clientCertificates.pfx');
    return {
      origin: normalizeCertOrigin(origin),
      certBase64: certBuf ? certBuf.toString('base64') : '',
      keyBase64: keyBuf ? keyBuf.toString('base64') : '',
      pfxBase64: pfxBuf ? pfxBuf.toString('base64') : '',
      passphrase: passphrase ?? '',
      tlsError: detectUnsupportedTlsCertificate({ cert: certBuf, key: keyBuf, pfx: pfxBuf, passphrase }),
    };
  });
}

function requestDefaults(options, clientCertificates = []) {
  const extraHTTPHeaders = normalizeHeaders(options.extraHTTPHeaders);
  if (!hasHeaderCI(extraHTTPHeaders, 'user-agent'))
    extraHTTPHeaders.push({ name: 'User-Agent', value: String(options.userAgent || defaultUserAgent()) });
  return {
    baseURL: options.baseURL ?? '',
    extraHTTPHeaders,
    timeout: validateNonNegativeInt('timeout', options.timeout) ?? DEFAULT_TIMEOUT_MS,
    maxRedirects: validateNonNegativeInt('maxRedirects', options.maxRedirects) ?? DEFAULT_MAX_REDIRECTS,
    failOnStatusCode: Boolean(options.failOnStatusCode),
    // Node's own switch for test environments with self-signed certificates.
    ignoreHTTPSErrors: Boolean(options.ignoreHTTPSErrors) || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0',
    httpCredentials: normalizeCredentials(options.httpCredentials),
    proxy: normalizeProxySettings(options.proxy),
    clientCertificates,
  };
}

export async function createRequestContext(options = {}) {
  if (options === null || typeof options !== 'object')
    throw new TypeError('options must be an object');
  options = {...hooks.requestDefaults?.(), ...options};
  requestDefaults(options);
  const clientCertificates = prepareClientCertificates(options.clientCertificates);
  const jar = new CookieJar(await loadStorageState(options.storageState));
  const pool = acquirePool(options.driverPath || process.env.BLOOD_API_DRIVER || DEFAULT_API_DRIVER);
  const context = new APIRequestContext(pool, { jar, defaults: async () => requestDefaults(options, clientCertificates) });
  hooks.requestCreated?.(context);
  return context;
}

export const request = {
  newContext: options => hooks.step ? hooks.step('Create request context', () => createRequestContext(options)) : createRequestContext(options),
};

// Use the browser context's cookie jar for API calls, including cookies set by
// redirects. Apply only changes made during this request back to the browser.
export function browserRequests(context) {
  const pool = {
    // Do not start or keep a driver process for contexts without API requests.
    async lease() {
      this.shared ??= acquirePool(process.env.BLOOD_API_DRIVER || DEFAULT_API_DRIVER);
      return this.shared.lease();
    },
    async release(worker) { await this.shared.release(worker); },
    async releaseRef() { await this.shared?.releaseRef(); },
  };
  return new APIRequestContext(pool, {
    jar: new BrowserCookies(context),
    closed: () => context.isClosed() ? context._closeReason ?? `${CLOSED_MESSAGE} (APIRequestContext is disposed)` : undefined,
    defaults: async () => requestDefaults({
      baseURL: context._baseURL,
      extraHTTPHeaders: Object.fromEntries((context._headers || []).map(h => [h.name, h.value])),
      timeout: context._timeout,
      ignoreHTTPSErrors: context._ignoreHTTPSErrors,
      httpCredentials: context._httpCredentials,
      proxy: context._proxy,
      userAgent: context._userAgent || await context._driver.userAgent(),
    }, requestCertificates.get(context)),
  });
}
