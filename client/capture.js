import { readFile } from 'node:fs/promises';
import { TimeoutError } from './errors.js';

const SCREENSHOT_KEYS = new Set([
  'path', 'type', 'quality', 'fullPage', 'clip', 'omitBackground',
  'animations', 'caret', 'scale', 'style', 'mask', 'maskColor', 'timeout',
]);

const PDF_KEYS = new Set([
  'path', 'scale', 'displayHeaderFooter', 'headerTemplate', 'footerTemplate',
  'printBackground', 'landscape', 'pageRanges', 'format', 'width', 'height',
  'margin', 'preferCSSPageSize', 'outline', 'tagged',
]);

const MEDIA_KEYS = new Set([
  'media', 'colorScheme', 'reducedMotion', 'forcedColors', 'contrast',
]);

const viewportState = new WeakMap();
const mediaState = new WeakMap();

function checkPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`Expected object for ${label}`);
}

function checkAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined && !allowed.has(key))
      throw new TypeError(`Unsupported ${label} option: ${key}`);
  }
}

function isSimplePngPath(options) {
  const keys = Object.keys(options).filter(k => options[k] !== undefined);
  return keys.length === 1 && keys[0] === 'path' &&
    typeof options.path === 'string' && options.path.length > 0 &&
    /\.png$/i.test(options.path);
}

function normalizeScreenshotOptions(page, options, isLocator) {
  checkPlainObject(options, 'screenshot options');
  checkAllowedKeys(options, SCREENSHOT_KEYS, 'screenshot');
  if (isLocator) {
    if (options.fullPage !== undefined)
      throw new TypeError('fullPage is not supported for element screenshots');
    if (options.clip !== undefined)
      throw new TypeError('clip is not supported for element screenshots');
  }
  const payload = {};
  for (const key of SCREENSHOT_KEYS) {
    if (options[key] === undefined) continue;
    if (key === 'mask') {
      if (!Array.isArray(options.mask))
        throw new TypeError('Expected array for screenshot.mask');
      payload.mask = options.mask.map(locator => {
        if (typeof locator === 'string') return locator;
        if (!locator || typeof locator !== 'object' || typeof locator._selector !== 'string')
          throw new TypeError('Expected Locator in screenshot.mask');
        if (typeof locator.page === 'function' && locator.page() !== page)
          throw new Error('Mask locator must belong to the same page');
        return locator._selector;
      });
    } else {
      payload[key] = options[key];
    }
  }
  if (payload.path !== undefined && typeof payload.path !== 'string')
    throw new TypeError('Expected string for screenshot.path');
  // JSON would turn NaN and Infinity into null, silently restoring the default.
  if (payload.timeout !== undefined && (!Number.isFinite(payload.timeout) || payload.timeout < 0))
    throw new TypeError('Expected non-negative finite screenshot.timeout');
  if (payload.type === undefined && payload.path !== undefined && !/\.(png|jpe?g|webp)$/i.test(payload.path))
    throw new Error(`path: unsupported screenshot file extension in ${payload.path}`);
  return payload;
}

function normalizePdfOptions(options) {
  checkPlainObject(options, 'pdf options');
  checkAllowedKeys(options, PDF_KEYS, 'pdf');
  const payload = {};
  for (const key of PDF_KEYS) {
    if (options[key] !== undefined) payload[key] = options[key];
  }
  return payload;
}

function normalizeViewportSize(viewportSize) {
  checkPlainObject(viewportSize, 'viewportSize');
  checkAllowedKeys(viewportSize, new Set(['width', 'height']), 'setViewportSize');
  const { width, height } = viewportSize;
  if (!Number.isInteger(width) || width < 1)
    throw new TypeError('Expected viewportSize.width to be a positive integer');
  if (!Number.isInteger(height) || height < 1)
    throw new TypeError('Expected viewportSize.height to be a positive integer');
  return { width, height };
}

function defaultMediaState() {
  return {
    media: null,
    colorScheme: null,
    reducedMotion: null,
    forcedColors: null,
    contrast: null,
  };
}

function normalizeMediaOptions(options) {
  checkPlainObject(options, 'emulateMedia options');
  checkAllowedKeys(options, MEDIA_KEYS, 'emulateMedia');
  const allowed = {media:['screen','print'], colorScheme:['dark','light','no-preference'],
    reducedMotion:['reduce','no-preference'], forcedColors:['active','none'], contrast:['more','no-preference']};
  const patch = {};
  for (const key of MEDIA_KEYS) {
    if (options[key] != null && !allowed[key].includes(options[key]))
      throw TypeError(key + ': expected one of (' + allowed[key].join('|') + '|no-override)');
    if (options[key] !== undefined) patch[key] = options[key];
  }
  return patch;
}

export function installCapture(page, request) {
  if (!page || (typeof page !== 'object' && typeof page !== 'function'))
    throw new TypeError('Expected page object');
  if (typeof request !== 'function')
    throw new TypeError('Expected bound request function');

  viewportState.set(page, null);
  mediaState.set(page, defaultMediaState());

  page.screenshot = async function screenshot(options = {}) {
    if (isSimplePngPath(options)) {
      await request('screenshot', '', options.path);
      return readFile(options.path);
    }
    const payload = normalizeScreenshotOptions(page, options, false);
    const base64 = await request('capture.screenshot', '', JSON.stringify(payload));
    return Buffer.from(base64, 'base64');
  };

  page._locatorScreenshot = async function _locatorScreenshot(selector, options = {}) {
    if (typeof selector !== 'string' || !selector.length)
      throw new TypeError('Expected non-empty selector string');
    const payload = normalizeScreenshotOptions(page, options, true);
    try {
      const base64 = await request('capture.screenshot', selector, JSON.stringify(payload));
      return Buffer.from(base64, 'base64');
    } catch (error) {
      if (/^capture\.screenshot: Timeout \d+ms exceeded waiting for /.test(error.message))
        throw new TimeoutError(error.message);
      throw error;
    }
  };

  page.pdf = async function pdf(options = {}) {
    const payload = normalizePdfOptions(options);
    const base64 = await request('capture.pdf', '', JSON.stringify(payload));
    return Buffer.from(base64, 'base64');
  };

  page.setViewportSize = async function setViewportSize(viewportSize) {
    const size = normalizeViewportSize(viewportSize);
    await request('capture.setViewportSize', '', JSON.stringify(size));
    viewportState.set(page, { width: size.width, height: size.height });
  };

  page.viewportSize = function viewportSize() {
    const size = viewportState.get(page);
    return size ? { width: size.width, height: size.height } : null;
  };

  page.emulateMedia = async function emulateMedia(options = {}) {
    const patch = normalizeMediaOptions(options);
    const prev = mediaState.get(page) || defaultMediaState();
    const next = { ...prev, ...patch };
    await request('capture.emulateMedia', '', JSON.stringify(next));
    mediaState.set(page, next);
  };

  return page;
}
