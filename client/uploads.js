import { resolve } from 'node:path';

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

function normalizeChooserTarget(info) {
  if (!info || typeof info !== 'object')
    throw new TypeError('FileChooser info must be an object');
  const target = {};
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
    this.#element = info.element ?? null;
  }

  page() { return this.#page; }
  element() { return this.#element; }
  isMultiple() { return this.#isMultiple; }

  async setFiles(files, options = {}) {
    if (this.#disposed)
      throw new Error('FileChooser has already been disposed');
    const body = normalizeUploadPayload(files, options);
    body.target = this.#target;
    if (options.release === true) body.release = true;
    await this.#request('upload.setChooserFiles', this.#selector, JSON.stringify(body));
    if (options.release === true) this.#disposed = true;
  }

  async dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#target.objectId || this.#target.chooserRef) {
      await this.#request(
        'upload.releaseChooser',
        '',
        JSON.stringify({
          objectId: this.#target.objectId || '',
          chooserRef: this.#target.chooserRef || '',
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
    const body = normalizeUploadPayload(files, options);
    await request('upload.setInputFiles', selector, JSON.stringify(body));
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
