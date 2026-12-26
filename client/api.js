import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_API_DRIVER = fileURLToPath(new URL('../api/api', import.meta.url));
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 20;

const workers = new Map();

function hasHeaderCI(headers, targetName) {
  const needle = targetName.toLowerCase();
  return headers.some(h => h.name.toLowerCase() === needle);
}

function setHeaderCI(headers, name, value) {
  const needle = name.toLowerCase();
  for (let i = headers.length - 1; i >= 0; i--) {
    if (headers[i].name.toLowerCase() === needle)
      headers.splice(i, 1);
  }
  headers.push({ name, value });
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

function normalizeCookie(cookie) {
  if (!cookie || typeof cookie !== 'object')
    throw new TypeError('Each cookie must be an object');
  if (typeof cookie.name !== 'string' || typeof cookie.value !== 'string')
    throw new TypeError('Cookie requires string name and value');
  if (typeof cookie.domain !== 'string' || !cookie.domain)
    throw new TypeError('Cookie requires non-empty string domain');
  const sameSite = cookie.sameSite === 'Strict' || cookie.sameSite === 'None' ? cookie.sameSite : 'Lax';
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: typeof cookie.path === 'string' && cookie.path ? cookie.path : '/',
    expires: typeof cookie.expires === 'number' && Number.isFinite(cookie.expires) ? cookie.expires : -1,
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite,
  };
}

async function normalizeStorageState(storageState) {
  if (storageState === undefined)
    return undefined;
  let parsed = storageState;
  if (typeof storageState === 'string')
    parsed = JSON.parse(await readFile(storageState, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cookies))
    throw new TypeError('storageState must be a file path or object with a cookies array');
  return {
    cookies: parsed.cookies.map(normalizeCookie),
    origins: Array.isArray(parsed.origins) ? parsed.origins : [],
  };
}

function escapeMultipartParam(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ');
}

function encodeMultipart(multipart) {
  if (!multipart || typeof multipart !== 'object' || Array.isArray(multipart))
    throw new TypeError('multipart must be a plain object');
  const boundary = '----PlaywrightBloodBoundary' + randomBytes(16).toString('hex');
  const chunks = [];
  for (const [field, value] of Object.entries(multipart)) {
    if (value === undefined)
      continue;
    const isFile = value !== null && typeof value === 'object' &&
      ('buffer' in value || value instanceof Uint8Array || value instanceof ArrayBuffer);
    if (isFile) {
      let buf;
      let fileName = 'blob';
      let mimeType = 'application/octet-stream';
      if (value instanceof Uint8Array) {
        buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      } else if (value instanceof ArrayBuffer) {
        buf = Buffer.from(value);
      } else {
        if (typeof value.name === 'string')
          fileName = value.name;
        if (typeof value.mimeType === 'string' && value.mimeType)
          mimeType = value.mimeType;
        if (typeof value.buffer === 'string')
          buf = Buffer.from(value.buffer, 'utf8');
        else if (value.buffer instanceof Uint8Array)
          buf = Buffer.from(value.buffer.buffer, value.buffer.byteOffset, value.buffer.byteLength);
        else if (value.buffer instanceof ArrayBuffer)
          buf = Buffer.from(value.buffer);
        else
          throw new TypeError(`Invalid multipart file buffer for field "${field}"`);
      }
      chunks.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${escapeMultipartParam(field)}"; filename="${escapeMultipartParam(fileName)}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`,
        'utf8',
      ));
      chunks.push(buf);
      chunks.push(Buffer.from('\r\n', 'utf8'));
    } else {
      chunks.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${escapeMultipartParam(field)}"\r\n\r\n` +
        `${String(value)}\r\n`,
        'utf8',
      ));
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

function encodeRequestBody(options, headers) {
  const { data, form, multipart } = options;
  const specified = [data !== undefined, form !== undefined, multipart !== undefined].filter(Boolean).length;
  if (specified > 1)
    throw new TypeError('Only one of "data", "form", or "multipart" may be specified');
  if (specified === 0)
    return { hasBody: false, bodyBase64: '' };

  if (form !== undefined) {
    let encoded;
    if (form instanceof URLSearchParams) {
      encoded = form.toString();
    } else if (form && typeof form === 'object' && !Array.isArray(form)) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(form)) {
        if (v !== undefined)
          sp.append(k, String(v));
      }
      encoded = sp.toString();
    } else {
      throw new TypeError('form must be a plain object or URLSearchParams');
    }
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'application/x-www-form-urlencoded' });
    const buf = Buffer.from(encoded, 'utf8');
    return { hasBody: true, bodyBase64: buf.toString('base64') };
  }

  if (multipart !== undefined) {
    const { body, contentType } = encodeMultipart(multipart);
    setHeaderCI(headers, 'Content-Type', contentType);
    return { hasBody: true, bodyBase64: body.toString('base64') };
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
    if (!hasHeaderCI(headers, 'content-type'))
      headers.push({ name: 'Content-Type', value: 'text/plain' });
    return { hasBody: true, bodyBase64: Buffer.from(data, 'utf8').toString('base64') };
  }
  if (!hasHeaderCI(headers, 'content-type'))
    headers.push({ name: 'Content-Type', value: 'application/json' });
  const jsonText = JSON.stringify(data);
  if (jsonText === undefined)
    throw new TypeError('data must be JSON-serializable, string, Buffer, or Uint8Array');
  return { hasBody: true, bodyBase64: Buffer.from(jsonText, 'utf8').toString('base64') };
}

function validateNonNegativeInt(name, value) {
  if (value === undefined)
    return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || !Number.isInteger(value))
    throw new TypeError(`${name} must be a non-negative integer`);
  return value;
}

class ApiWorker {
  #driverPath;
  #child;
  #exited;
  #pending;
  #failure;
  #shutdownAcknowledged = false;
  #nextId = 1;
  #tail = Promise.resolve();
  #activeContexts = 0;

  constructor(driverPath) {
    this.#driverPath = driverPath;
    const child = this.#child = spawn(driverPath, [], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    this.#exited = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(`Blood API driver exited (${signal || code})`));
        resolve(code);
      });
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for (const stream of [child, child.stdin, lines])
      stream.on('error', error => this.#fail(error));
    lines.on('line', line => this.#receive(line));
    lines.on('close', () => {
      if (!this.#shutdownAcknowledged)
        this.#fail(new Error('Blood API driver closed stdout unexpectedly'));
    });
  }

  async ready() {
    await once(this.#child, 'spawn');
  }

  run(operation) {
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  addRef() {
    this.#activeContexts++;
  }

  async releaseRef() {
    this.#activeContexts = Math.max(0, this.#activeContexts - 1);
    if (this.#activeContexts === 0)
      await this.close();
  }

  async send(method, { context = '', payload = '' } = {}) {
    if (this.#failure)
      throw this.#failure;
    const id = String(this.#nextId++);
    const req = { id, method, context, payload };
    const reply = Promise.withResolvers();
    this.#pending = { id, method, ...reply };
    const written = new Promise((resolve, reject) => {
      this.#child.stdin.write(JSON.stringify(req) + '\n', err => err ? reject(err) : resolve());
    });
    const [result] = await Promise.all([reply.promise, written]);
    return result;
  }

  #receive(line) {
    const pending = this.#pending;
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      return this.#fail(new Error('Invalid JSON from Blood API driver'));
    }
    if (!pending || response?.id !== pending.id || typeof response.ok !== 'boolean')
      return this.#fail(new Error('Invalid or out-of-order response from Blood API driver'));
    this.#pending = undefined;
    if (response.ok) {
      if (pending.method === 'shutdown')
        this.#shutdownAcknowledged = true;
      pending.resolve(response.value);
    } else {
      const err = new Error(`${pending.method}: ${response.error || 'Unknown error'}`);
      if (typeof response.code === 'string')
        err.code = response.code;
      pending.reject(err);
    }
  }

  #fail(error) {
    if (this.#failure)
      return;
    this.#failure = error;
    if (workers.get(this.#driverPath) === this)
      workers.delete(this.#driverPath);
    this.#pending?.reject(error);
    this.#pending = undefined;
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill('SIGKILL');
  }

  async close() {
    if (workers.get(this.#driverPath) === this)
      workers.delete(this.#driverPath);
    if (this.#failure) {
      await this.#exited;
      return;
    }
    const timeout = new Error('Blood API driver shutdown timed out');
    const timer = setTimeout(() => this.#fail(timeout), 5_000);
    try {
      await this.run(async () => {
        if (this.#failure || this.#activeContexts > 0)
          return;
        await this.send('shutdown');
        this.#child.stdin.end();
        const code = await this.#exited;
        if (code !== 0 && !this.#shutdownAcknowledged)
          throw this.#failure;
      });
    } catch (error) {
      this.#fail(error);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function acquireWorker(driverPath) {
  let worker = workers.get(driverPath);
  if (!worker) {
    worker = new ApiWorker(driverPath);
    workers.set(driverPath, worker);
    try {
      await worker.ready();
    } catch (error) {
      if (workers.get(driverPath) === worker)
        workers.delete(driverPath);
      throw error;
    }
  }
  worker.addRef();
  return worker;
}

export class APIResponse {
  #url;
  #status;
  #statusText;
  #headersArray;
  #headers;
  #body;
  #disposed = false;

  constructor({ url, status, statusText, headers, bodyBase64 }) {
    this.#url = url;
    this.#status = status;
    this.#statusText = statusText;
    this.#headersArray = headers.map(h => ({ name: h.name, value: h.value }));
    const map = {};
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
    this.#body = bodyBase64 ? Buffer.from(bodyBase64, 'base64') : Buffer.alloc(0);
  }

  url() { return this.#url; }
  status() { return this.#status; }
  statusText() { return this.#statusText; }
  ok() { return this.#status >= 200 && this.#status <= 299; }
  headers() { return { ...this.#headers }; }
  headersArray() { return this.#headersArray.map(h => ({ name: h.name, value: h.value })); }

  async body() {
    if (this.#disposed)
      throw new Error('Response has been disposed');
    return Buffer.from(this.#body);
  }

  async text() {
    return (await this.body()).toString('utf8');
  }

  async json() {
    return JSON.parse(await this.text());
  }

  async dispose() {
    this.#disposed = true;
    this.#body = Buffer.alloc(0);
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }

  toString() {
    const lines = [`APIResponse: ${this.#status} ${this.#statusText}`];
    for (const h of this.#headersArray)
      lines.push(`  ${h.name}: ${h.value}`);
    return lines.join('\n');
  }
}

export class APIRequestContext {
  #worker;
  #contextId;
  #disposed = false;

  constructor(worker, contextId) {
    this.#worker = worker;
    this.#contextId = contextId;
  }

  #assertNotDisposed() {
    if (this.#disposed)
      throw new Error('APIRequestContext is disposed');
  }

  async fetch(urlOrRequest, options = {}) {
    this.#assertNotDisposed();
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
    const { hasBody, bodyBase64 } = encodeRequestBody(options, headers);
    const payload = {
      url,
      method,
      headers,
      params,
      bodyBase64,
      hasBody,
      timeout: validateNonNegativeInt('timeout', options.timeout),
      maxRedirects: validateNonNegativeInt('maxRedirects', options.maxRedirects),
      failOnStatusCode: options.failOnStatusCode,
      ignoreHTTPSErrors: options.ignoreHTTPSErrors,
      maxRetries: validateNonNegativeInt('maxRetries', options.maxRetries) ?? 0,
    };

    const result = await this.#worker.run(() => {
      this.#assertNotDisposed();
      return this.#worker.send('fetch', {
        context: this.#contextId,
        payload: JSON.stringify(payload),
      });
    });
    return new APIResponse(result);
  }

  get(url, options = {}) { return this.fetch(url, { ...options, method: 'GET' }); }
  post(url, options = {}) { return this.fetch(url, { ...options, method: 'POST' }); }
  put(url, options = {}) { return this.fetch(url, { ...options, method: 'PUT' }); }
  patch(url, options = {}) { return this.fetch(url, { ...options, method: 'PATCH' }); }
  delete(url, options = {}) { return this.fetch(url, { ...options, method: 'DELETE' }); }
  head(url, options = {}) { return this.fetch(url, { ...options, method: 'HEAD' }); }

  async storageState(options = {}) {
    this.#assertNotDisposed();
    const state = await this.#worker.run(() => {
      this.#assertNotDisposed();
      return this.#worker.send('storageState', { context: this.#contextId });
    });
    if (options?.path)
      await writeFile(options.path, JSON.stringify(state, null, 2), 'utf8');
    return state;
  }

  /** Integration hook for future BrowserContext cookie sharing. */
  async _addCookies(cookies) {
    this.#assertNotDisposed();
    if (!Array.isArray(cookies))
      throw new TypeError('cookies must be an array');
    const normalized = cookies.map(normalizeCookie);
    await this.#worker.run(() => {
      this.#assertNotDisposed();
      return this.#worker.send('addCookies', {
        context: this.#contextId,
        payload: JSON.stringify({ cookies: normalized }),
      });
    });
  }

  /** Integration hook for future BrowserContext cookie sharing. */
  async _clearCookies() {
    this.#assertNotDisposed();
    await this.#worker.run(() => {
      this.#assertNotDisposed();
      return this.#worker.send('clearCookies', { context: this.#contextId });
    });
  }

  async dispose() {
    if (this.#disposed)
      return;
    this.#disposed = true;
    try {
      await this.#worker.run(() => this.#worker.send('disposeContext', { context: this.#contextId }));
    } catch {
      // Context teardown is best-effort if the worker already exited.
    } finally {
      await this.#worker.releaseRef();
    }
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}

export const request = {
  async newContext(options = {}) {
    if (options === null || typeof options !== 'object')
      throw new TypeError('options must be an object');
    const driverPath = options.driverPath || process.env.BLOOD_API_DRIVER || DEFAULT_API_DRIVER;
    const extraHTTPHeaders = normalizeHeaders(options.extraHTTPHeaders);
    if (options.userAgent !== undefined && !hasHeaderCI(extraHTTPHeaders, 'user-agent'))
      extraHTTPHeaders.push({ name: 'User-Agent', value: String(options.userAgent) });
    if (options.httpCredentials !== undefined) {
      const { username = '', password = '' } = options.httpCredentials || {};
      if (!hasHeaderCI(extraHTTPHeaders, 'authorization')) {
        const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
        extraHTTPHeaders.push({ name: 'Authorization', value: `Basic ${token}` });
      }
    }
    const storageState = await normalizeStorageState(options.storageState);
    const payload = {
      baseURL: options.baseURL ?? '',
      extraHTTPHeaders,
      timeout: validateNonNegativeInt('timeout', options.timeout) ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: validateNonNegativeInt('maxRedirects', options.maxRedirects) ?? DEFAULT_MAX_REDIRECTS,
      failOnStatusCode: Boolean(options.failOnStatusCode),
      ignoreHTTPSErrors: Boolean(options.ignoreHTTPSErrors),
    };
    if (storageState !== undefined)
      payload.storageState = storageState;

    const worker = await acquireWorker(driverPath);
    try {
      const contextId = await worker.run(() => worker.send('newContext', {
        payload: JSON.stringify(payload),
      }));
      return new APIRequestContext(worker, contextId);
    } catch (error) {
      await worker.releaseRef();
      throw error;
    }
  },
};

// Use the browser context's cookie jar for API calls, including cookies set by
// redirects. Apply only changes made during this request back to the browser.
export function browserRequests(context) {
  let disposed = false;
  function checkOpen() {
    if (disposed || context.isClosed()) throw Error('APIRequestContext is disposed');
  }
  const key = cookie => JSON.stringify([cookie.domain, cookie.path, cookie.name]);
  const api = {
    async fetch(input, options = {}) {
      checkOpen();
      const cookies = await context.cookies();
      const headers = Object.fromEntries((context._headers || []).map(h => [h.name,h.value]));
      const worker = await request.newContext({baseURL:context._baseURL,storageState:{cookies},extraHTTPHeaders:headers,timeout:context._timeout});
      try {
        const response = await worker.fetch(input, options);
        const before = new Map(cookies.map(c => [key(c),normalizeCookie(c)]));
        const after = await worker.storageState();
        const changed = [];
        for (const cookie of after.cookies) {
          const old = before.get(key(cookie));
          if (!old || JSON.stringify(old) !== JSON.stringify(normalizeCookie(cookie))) changed.push(cookie);
          before.delete(key(cookie));
        }
        checkOpen();
        if (changed.length) await context.addCookies(changed);
        for (const {domain,path,name} of before.values()) await context.clearCookies({domain,path,name});
        return response;
      } finally { await worker.dispose(); }
    },
    async storageState(options) { checkOpen(); return context.storageState(options); },
    async dispose() { disposed = true; },
    async [Symbol.asyncDispose]() { await this.dispose(); },
  };
  for (const method of ['GET','HEAD','POST','PUT','PATCH','DELETE'])
    api[method.toLowerCase()] = (url,options) => api.fetch(url,{...options,method});
  return api;
}
