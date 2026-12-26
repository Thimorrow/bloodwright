// Answers requests from a HAR file. The matching rules follow HarRouter and
// HarBackend of Playwright 1.66.1 (Apache-2.0).
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { dirname, relative, isAbsolute, resolve, sep } from 'node:path';
import { recordHar } from './har-recorder.js';
import { ZipArchive } from './har-zip.js';

// A HAR may come from somebody else. Bound everything it can make us load.
const MAX_LOG_BYTES = 256 * 1024 * 1024;
const MAX_CONTENT_BYTES = 64 * 1024 * 1024;
const redirectStatus = [301, 302, 303, 307, 308];

function isInside(root, path) {
  const rest = relative(root, path);
  return !!rest && rest !== '..' && !rest.startsWith('..' + sep) && !isAbsolute(rest);
}

// Compare resolved paths, so a link next to the HAR cannot leave its directory.
async function readAttachment(directory, name) {
  const path = resolve(directory, name);
  if (!isInside(directory, path)) throw Error('HAR entry _file escapes base directory: ' + name);
  const actual = await realpath(path);
  if (!isInside(await realpath(directory), actual)) throw Error('HAR entry _file escapes base directory: ' + name);
  const file = await open(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error('HAR entry _file is not a regular file: ' + name);
    if (info.size > MAX_CONTENT_BYTES) throw RangeError('HAR entry _file exceeds ' + MAX_CONTENT_BYTES + ' bytes: ' + name);
    return await file.readFile();
  } finally { await file.close(); }
}

function countMatchingHeaders(recorded = [], headers) {
  const set = new Set(headers.map(h => h.name.toLowerCase() + ':' + h.value));
  return recorded.filter(h => set.has(h.name.toLowerCase() + ':' + h.value)).length;
}

function multipartBoundary(headers) {
  const type = headers.find(h => h.name.toLowerCase() === 'content-type')?.value;
  return type?.includes('multipart/form-data') ? type.match(/boundary=(\S+)/)?.[1] : undefined;
}

class HarFile {
  #log;
  #read;
  #cache = new Map();
  #cached = 0;

  constructor(log, read) { this.#log = log; this.#read = read; }

  static async open(path) {
    if (!/\.zip$/i.test(path)) {
      const file = JSON.parse(await readFile(path, 'utf8'));
      return new HarFile(file.log, name => readAttachment(dirname(path), name));
    }
    const archive = await ZipArchive.open(path);
    const name = archive.names().find(name => /\.har$/i.test(name));
    if (!name) throw Error('Specified archive does not have a .har file');
    const file = JSON.parse((await archive.read(name, MAX_LOG_BYTES)).toString());
    return new HarFile(file.log, name => archive.read(name, MAX_CONTENT_BYTES));
  }

  // Many entries can refer to the same file. Do not inflate it for each one.
  async #content({_file: name, text, encoding}) {
    if (!name) return Buffer.from(text || '', encoding === 'base64' ? 'base64' : 'utf8');
    const known = this.#cache.get(name);
    if (known) return known;
    const body = await this.#read(name);
    if (this.#cache.has(name)) return body;
    this.#cached += body.length;
    for (const [key, value] of this.#cache) {
      if (this.#cached <= MAX_CONTENT_BYTES) break;
      this.#cache.delete(key);
      this.#cached -= value.length;
    }
    this.#cache.set(name, body);
    return body;
  }

  async #samePost(recorded, headers, postData) {
    const body = await this.#content(recorded.postData);
    if (body.equals(postData)) return true;
    // Every multipart/form-data request has a new boundary.
    const boundary = multipartBoundary(headers);
    const previous = boundary && multipartBoundary(recorded.headers);
    return !!previous && postData.toString().replaceAll(boundary, '') === body.toString().replaceAll(previous, '');
  }

  async #find(url, method, headers, postData) {
    const visited = new Set();
    for (;;) {
      let entry, best = -1;
      for (const candidate of this.#log.entries) {
        const {request} = candidate;
        if (request.url !== url || request.method !== method) continue;
        if (method === 'POST' && postData && request.postData && !await this.#samePost(request, headers, postData)) continue;
        // The first of several entries with the same score wins.
        const score = countMatchingHeaders(request.headers, headers);
        if (score > best) [entry, best] = [candidate, score];
      }
      if (!entry) return;
      if (visited.has(entry)) throw Error('Found redirect cycle for ' + url);
      visited.add(entry);
      const {status} = entry.response;
      const location = entry.response.headers.find(h => h.name.toLowerCase() === 'location');
      if (!redirectStatus.includes(status) || !location) return entry;
      url = new URL(location.value, url).href;
      if (((status === 301 || status === 302) && method === 'POST') || (status === 303 && !['GET', 'HEAD'].includes(method)))
        method = 'GET';
    }
  }

  async lookup(request) {
    const entry = await this.#find(request.url(), request.method(), await request.headersArray(), request.postDataBuffer());
    if (!entry) return;
    // Restart a redirected navigation so that the document gets the final URL.
    if (entry.request.url !== request.url() && request.isNavigationRequest()) return {redirect:entry.request.url};
    const {status, headers: list, content} = entry.response;
    // Recorded requests without a response were cancelled or never finished.
    if (status === -1) return {stall:true};
    const headers = Object.create(null);
    for (const {name, value} of list) {
      // HTTP/2 pseudo fields of other recorders are not response headers.
      if (name.startsWith(':')) continue;
      if (name.toLowerCase() !== 'set-cookie') headers[name] = value;
      else headers['set-cookie'] = headers['set-cookie'] === undefined ? value : headers['set-cookie'] + '\n' + value;
    }
    return {response:{status, headers, body:await this.#content(content)}};
  }
}

export function installHar(owner) {
  owner.routeFromHAR = async (path, options = {}) => {
    if (owner.isClosed()) throw Error('Target page, context or browser has been closed');
    if (typeof path !== 'string' || !path) throw TypeError('Expected a HAR file path');
    const {url, notFound = 'abort', update, updateContent, updateMode} = options;
    if (!['abort', 'fallback'].includes(notFound)) throw TypeError('notFound: expected one of (abort|fallback)');
    if (update) {
      const context = owner._context ?? owner;
      recordHar(context, {path, content:updateContent ?? 'attach', mode:updateMode ?? 'minimal', urlFilter:url},
        owner._context ? owner : undefined);
      return;
    }
    const har = await HarFile.open(resolve(path));
    const reported = new Set();
    await owner.route(url || '**/*', async route => {
      let found;
      try {
        found = await har.lookup(route.request());
        if (found?.response) return await route.fulfill(found.response);
      } catch (error) {
        // A damaged entry counts as missing. Name the reason once.
        if (!reported.has(error.message)) process.emitWarning('HAR: ' + error.message);
        reported.add(error.message);
        found = undefined;
      }
      if (found?.redirect) return route._redirectNavigation(found.redirect);
      if (found?.stall) return route._stall();
      return notFound === 'abort' ? route.abort() : route.fallback();
    });
  };
}
