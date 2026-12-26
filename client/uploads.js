import { readFile, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { ElementHandle } from './handles.js';

// Keep aligned with driver.blood's 16 MiB single-line request cap.
const MAX_DRIVER_LINE_BYTES = 16 * 1024 * 1024;
// Keep aligned with Playwright's 50 MiB in-memory payload limit.
const MAX_PAYLOAD_BYTES = 50 * 1024 * 1024;

const MIME_BY_EXT = {
  txt: 'text/plain',
  text: 'text/plain',
  log: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  csv: 'text/csv',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  json: 'application/json',
  xml: 'application/xml',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  gzip: 'application/gzip',
  tar: 'application/x-tar',
  wasm: 'application/wasm',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
};

function inferMimeType(name) {
  const base = name.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return 'application/octet-stream';
  return MIME_BY_EXT[base.slice(dot + 1).toLowerCase()] || 'application/octet-stream';
}

function isFilePayload(item) {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}

function normalizeTimeout(options) {
  if (!options || options.timeout === undefined) return undefined;
  const timeout = options.timeout;
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout < 0 || !Number.isInteger(timeout))
    throw new TypeError('timeout must be a non-negative integer');
  return timeout;
}

function normalizeBuffer(buffer) {
  if (Buffer.isBuffer(buffer)) return buffer;
  if (buffer instanceof Uint8Array) return Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buffer instanceof ArrayBuffer) return Buffer.from(buffer);
  throw new TypeError('File payload buffer must be a Buffer or Uint8Array');
}

function validatePayloadName(name) {
  if (typeof name !== 'string' || !name.length || name.includes('\0'))
    throw new TypeError('File payload name must be a non-empty string');
  if (name.startsWith('/') || name.startsWith('\\'))
    throw new TypeError('File payload name must be relative');
  const segments = name.split(/[\\/]/);
  if (segments.includes('..'))
    throw new TypeError('File payload name must not contain parent traversal segments');
}

export function normalizeUploadPayload(files, options = {}) {
  const timeout = normalizeTimeout(options);
  const items = Array.isArray(files) ? files : [files];
  if (items.length === 0) {
    const body = { kind: 'clear' };
    if (timeout !== undefined) body.timeout = timeout;
    return body;
  }

  const hasString = items.some(item => typeof item === 'string');
  const hasPayload = items.some(isFilePayload);
  if (hasString && hasPayload)
    throw new Error('File paths cannot be mixed with buffers');

  if (hasString) {
    if (!items.every(item => typeof item === 'string'))
      throw new TypeError('Expected file path string or FilePayload object');
    const paths = items.map(item => {
      if (!item.length || item.includes('\0'))
        throw new TypeError('File path must be a non-empty string without NUL bytes');
      return resolve(item);
    });
    const body = { kind: 'paths', paths };
    if (timeout !== undefined) body.timeout = timeout;
    return body;
  }

  let totalBytes = 0;
  const payloads = items.map(item => {
    if (!isFilePayload(item))
      throw new TypeError('Expected file path string or FilePayload object');
    validatePayloadName(item.name);
    const bytes = normalizeBuffer(item.buffer);
    totalBytes += bytes.length;
    if (totalBytes > MAX_PAYLOAD_BYTES)
      throw new Error('Cannot set buffer larger than 50Mb, please write it to a file and pass its path instead.');
    const mimeType = typeof item.mimeType === 'string' && item.mimeType.length
      ? item.mimeType
      : inferMimeType(item.name);
    const payload = { name: item.name, mimeType, buffer: bytes.toString('base64') };
    if (item.lastModifiedMs !== undefined) {
      if (typeof item.lastModifiedMs !== 'number' || !Number.isFinite(item.lastModifiedMs) || item.lastModifiedMs < 0)
        throw new TypeError('lastModifiedMs must be a non-negative finite number');
      payload.lastModifiedMs = item.lastModifiedMs;
    }
    return payload;
  });

  const body = { kind: 'payloads', payloads };
  if (timeout !== undefined) body.timeout = timeout;
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded, 'utf8') > MAX_DRIVER_LINE_BYTES - 65536) {
    throw new Error(
      'Encoded file payload exceeds the 16 MiB Blood driver line limit; write it to a file and pass its path instead.'
    );
  }
  return body;
}

// A synthetic DragEvent requires File objects in the target document.
export async function dropPayload({files, data} = {}, position) {
  const values = Object.entries(data ?? {});
  if (values.some(([,value]) => typeof value !== 'string')) throw TypeError('Drop data values must be strings');
  if (position && (!Number.isFinite(position.x) || !Number.isFinite(position.y)))
    throw TypeError('Drop position must have finite x and y coordinates');
  let payload = normalizeUploadPayload(files ?? []);
  if (payload.kind === 'paths') {
    const buffers = [];
    let total = 0;
    for (const path of payload.paths) {
      const file = await stat(path);
      if (!file.isFile()) throw Error('Drop requires regular files');
      total += file.size;
      if (total > MAX_DRIVER_LINE_BYTES * 3 / 4) throw Error('Drop files exceed the Blood driver line limit');
      buffers.push({name:basename(path), buffer:await readFile(path), lastModifiedMs:file.mtimeMs});
    }
    payload = normalizeUploadPayload(buffers);
  }
  if (!values.length && !payload.payloads?.length)
    throw Error('At least one of "files" or "data" must be provided.');
  return JSON.stringify({files:payload.payloads ?? [], data:values, position});
}

function normalizeChooserTarget(info) {
  if (!info || typeof info !== 'object')
    throw new TypeError('FileChooser info must be an object');
  const target = {};
  if (info.world) target.world = info.world;
  if (typeof info.backendNodeId === 'number' && Number.isInteger(info.backendNodeId) && info.backendNodeId > 0)
    target.backendNodeId = info.backendNodeId;
  if (typeof info.objectId === 'string' && info.objectId.length > 0)
    target.objectId = info.objectId;
  if (typeof info.chooserRef === 'string' && info.chooserRef.length > 0)
    target.chooserRef = info.chooserRef;
  if (!target.backendNodeId && !target.objectId && !target.chooserRef && typeof info.selector !== 'string')
    throw new TypeError('FileChooser requires backendNodeId, objectId, chooserRef, or selector');
  return target;
}

function withDefaultTimeout(page, options) {
  if (options && options.timeout !== undefined) return options;
  const fallback = page?._timeout ?? page?._context?._timeout;
  if (fallback === undefined) return options || {};
  return { ...(options || {}), timeout: fallback };
}

const kEnsureHandle = Symbol('ensureChooserHandle');

class ChooserElementHandle {
  #chooser;
  #page;
  #request;
  #target;
  #selector;
  #resolved = null;
  #resolving = null;
  #disposed = false;

  constructor(chooser, page, request, target, selector) {
    this.#chooser = chooser;
    this.#page = page;
    this.#request = request;
    this.#target = target;
    this.#selector = selector;
  }

  asElement() {
    return this;
  }

  toString() {
    return this.#resolved ? this.#resolved.toString() : 'JSHandle@node';
  }

  async [kEnsureHandle]() {
    if (this.#disposed)
      throw new Error('JSHandle is disposed');
    if (this.#resolved) return this.#resolved;
    if (!this.#resolving) {
      this.#resolving = this.#request(
        'upload.resolveChooserElement',
        this.#selector,
        JSON.stringify({ target: this.#target })
      ).then(raw => {
        const desc = JSON.parse(raw);
        this.#resolved = new ElementHandle(this.#page, this.#request, desc);
        return this.#resolved;
      }, err => {
        this.#resolving = null;
        throw err;
      });
    }
    return this.#resolving;
  }

  async setInputFiles(files, options = {}) {
    if (this.#disposed)
      throw new Error('JSHandle is disposed');
    return this.#chooser.setFiles(files, options);
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#resolved) {
      await this.#resolved.dispose();
    }
  }

  async [Symbol.asyncDispose]() {
    await this.dispose();
  }
}

for (const name of [
  'evaluate', 'evaluateHandle', 'getProperty', 'getProperties', 'jsonValue',
  'contentFrame', 'ownerFrame', '$', '$$', '$eval', '$$eval',
  'textContent', 'innerHTML', 'innerText', 'getAttribute', 'inputValue',
  'isChecked', 'isDisabled', 'isEditable', 'isEnabled', 'isHidden', 'isVisible',
  'boundingBox', 'press', 'type', 'fill', 'focus', 'click', 'dblclick',
  'hover', 'check', 'uncheck', 'setChecked', 'selectOption', 'selectText',
  'dispatchEvent', 'scrollIntoViewIfNeeded', 'waitForElementState', 'screenshot',
]) {
  ChooserElementHandle.prototype[name] = async function(...args) {
    const handle = await this[kEnsureHandle]();
    return handle[name](...args);
  };
}

export class FileChooser {
  #page;
  #request;
  #target;
  #selector;
  #isMultiple;
  #element;
  #disposed = false;

  constructor(page, request, info) {
    this.#page = page;
    this.#request = request;
    this.#target = normalizeChooserTarget(info);
    this.#selector = typeof info.selector === 'string' ? info.selector : '';
    this.#isMultiple = Boolean(
      info.isMultiple ?? info.multiple ?? info.mode === 'selectMultiple'
    );
    if (info.element !== undefined) {
      this.#element = info.element;
    } else if (this.#target.objectId && typeof page?._remoteHandle === 'function') {
      this.#element = page._remoteHandle(
        { objectId: this.#target.objectId, subtype: 'node' },
        'JSHandle@node'
      );
    } else {
      this.#element = new ChooserElementHandle(this, page, request, this.#target, this.#selector);
    }
  }

  page() { return this.#page; }
  element() { return this.#element; }
  isMultiple() { return this.#isMultiple; }
  _setMultiple(value) { this.#isMultiple = value; }

  async setFiles(files, options = {}) {
    if (this.#disposed)
      throw new Error('FileChooser has already been disposed');
    const body = normalizeUploadPayload(files, withDefaultTimeout(this.#page, options));
    body.target = this.#target;
    if (options.release === true) body.release = true;
    await this.#request('upload.setChooserFiles', this.#selector, JSON.stringify(body));
    if (options.release === true) this.#disposed = true;
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#element && typeof this.#element.dispose === 'function') {
      await this.#element.dispose().catch(() => {});
    }
    if (this.#target.objectId || this.#target.chooserRef) {
      await this.#request(
        'upload.releaseChooser',
        '',
        JSON.stringify({
          objectId: this.#target.objectId || '',
          chooserRef: this.#target.chooserRef || '',
          world: this.#target.world,
        })
      );
    }
  }
}

export function createFileChooser(page, request, info) {
  return new FileChooser(page, request, info);
}

/**
 * Installs upload helpers on a Page instance without creating a second page
 * event hub. The parent's event infrastructure should:
 *  - call `page._setFileChooserIntercept(true/false)` when 'filechooser' listeners change
 *  - call `page._createFileChooser(event)` when a native Page.fileChooserOpened arrives
 *    and emit the returned FileChooser on the page's single event emitter.
 */
export function installUploads(page, request) {
  if (typeof request !== 'function')
    throw new TypeError('installUploads requires a bound request(method, selector, value) function');

  async function setInputFiles(selector, files, options = {}) {
    if (typeof selector !== 'string' || !selector.length)
      throw new TypeError('setInputFiles requires a non-empty selector');
    const body = normalizeUploadPayload(files, withDefaultTimeout(page, options));
    await request('upload.setInputFiles', selector, JSON.stringify(body));
    await page._bindingDispatch;
  }

  async function setFileChooserIntercept(enabled) {
    if (typeof enabled !== 'boolean')
      throw new TypeError('setFileChooserIntercept requires a boolean');
    await request('upload.setInterceptFileChooser', '', JSON.stringify({ enabled }));
  }

  function createChooser(info) {
    return new FileChooser(page, request, info);
  }

  page.setInputFiles = setInputFiles;
  page._setFileChooserIntercept = setFileChooserIntercept;
  page._createFileChooser = createChooser;

  return {
    setInputFiles,
    setFileChooserIntercept,
    createFileChooser: createChooser,
  };
}
