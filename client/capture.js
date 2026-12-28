import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname } from 'node:path';
import { MULTIPART_MIME_TYPES as MIME_TYPES } from './api.js';
import { takeScreenshot } from './screenshot-steps.js';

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

// Playwright's own tests pause before and after the image.
function splitTestHooks(options) {
  const rest = { ...options }, hooks = {};
  for (const [option, hook] of [['__testHookBeforeScreenshot', 'beforeCapture'], ['__testHookAfterScreenshot', 'afterCapture']]) {
    if (typeof rest[option] !== 'function') continue;
    hooks[hook] = rest[option];
    delete rest[option];
  }
  return Object.keys(hooks).length ? { rest, hooks } : { rest: options, hooks };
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
        return locator._target ?? locator._selector;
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
    throw new Error(`path: unsupported mime type "${MIME_TYPES[extname(payload.path).toLowerCase()] ?? 'application/octet-stream'}", unsupported screenshot file extension in ${payload.path}`);
  if (payload.quality !== undefined && (payload.type ?? (/\.(jpe?g|webp)$/i.test(payload.path ?? '') ? '' : 'png')) === 'png')
    throw new Error('options.quality is unsupported for the png screenshots');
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

export function checkWindowViewport(browser, size) {
  if (size && process.platform === 'win32' && browser?._headed && browser.browserType().name() === 'webkit' &&
      (size.width < 250 || size.height < 240))
    throw Error('WebKit on Windows has a minimal viewport of 250x240.');
}

export function normalizeViewportSize(viewportSize, name = 'viewportSize') {
  checkPlainObject(viewportSize, name);
  checkAllowedKeys(viewportSize, new Set(['width', 'height']), name);
  const { width, height } = viewportSize;
  if (!Number.isInteger(width) || width < 1)
    throw new TypeError(`Expected ${name}.width to be a positive integer`);
  if (!Number.isInteger(height) || height < 1)
    throw new TypeError(`Expected ${name}.height to be a positive integer`);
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

export function contextMediaOptions({colorScheme, reducedMotion, contrast, forcedColors}) {
  return normalizeMediaOptions({colorScheme, reducedMotion, contrast, forcedColors});
}

export function installCapture(page, request, viewport = null, media = {}) {
  if (!page || (typeof page !== 'object' && typeof page !== 'function'))
    throw new TypeError('Expected page object');
  if (typeof request !== 'function')
    throw new TypeError('Expected bound request function');

  viewportState.set(page, viewport);
  mediaState.set(page, {...defaultMediaState(), ...media});

  // A mobile page without a viewport meta tag lays out wider than its
  // viewport, and the driver would capture that whole layout. Like Playwright,
  // ask for the viewport: the driver then applies the visual viewport's scale.
  // Only Chromium scales its clips, the others would crop.
  const viewportClip = payload => {
    const size = viewportState.get(page);
    if (!size || page._driver?.engine !== 'chromium' || payload.fullPage || payload.clip) return payload;
    return {...payload, clip:{x:0, y:0, width:size.width, height:size.height}};
  };

  const timeoutOf = options => options.timeout ?? page._timeout ?? page._context?._timeout ?? 30000;
  const capture = async (options, payload, selector, hooks) => {
    const format = payload.type ?? (payload.path && extname(payload.path).slice(1).toLowerCase());
    const webp = process.platform === 'darwin' && page._driver?.engine === 'webkit' && format === 'webp';
    const {path, quality} = payload;
    if (webp) {
      if (quality !== undefined && !Number.isInteger(quality))
        throw TypeError('Expected options.quality to be an integer between 0 and 100');
      if (quality < 0 || quality > 100)
        throw RangeError('Expected options.quality to be between 0 and 100 (inclusive), got ' + quality);
      payload = {...payload, type:'png', path:undefined, quality:undefined};
    }
    const image = Buffer.from(await takeScreenshot(page, {
      request, selector, value: JSON.stringify(payload), timeout: timeoutOf(options), ...hooks,
    }), 'base64');
    if (!webp) return image;
    // macOS WebKit has no WebP encoder. Never write a PNG under a WebP name.
    const {encodeWebP} = await import('./webp.js');
    const encoded = await encodeWebP(image, quality);
    if (path) {
      await mkdir(dirname(path), {recursive:true});
      await writeFile(path, encoded);
    }
    return encoded;
  };

  page.screenshot = async function screenshot(options = {}) {
    if (isSimplePngPath(options)) {
      const { path } = options;
      // The short path command cannot carry a clip, so only mobile pages leave it.
      const payload = page._context?._isMobile ? viewportClip({ path }) : { path };
      const first = payload.clip ? undefined : ['screenshot', '', path];
      await takeScreenshot(page, { request, first, value: JSON.stringify(payload), timeout: timeoutOf({}) });
      return readFile(path);
    }
    const { rest, hooks } = splitTestHooks(options);
    return capture(rest, viewportClip(normalizeScreenshotOptions(page, rest, false)), '', hooks);
  };

  page._locatorScreenshot = async function _locatorScreenshot(selector, options = {}) {
    if (typeof selector !== 'string' || !selector.length)
      throw new TypeError('Expected non-empty selector string');
    const { rest, hooks } = splitTestHooks(options);
    return capture(rest, normalizeScreenshotOptions(page, rest, true), selector, hooks);
  };

  page.pdf = async function pdf(options = {}) {
    const payload = normalizePdfOptions(options);
    const base64 = await request('capture.pdf', '', JSON.stringify(payload));
    return Buffer.from(base64, 'base64');
  };

  page.setViewportSize = async function setViewportSize(viewportSize) {
    const size = normalizeViewportSize(viewportSize);
    checkWindowViewport(page._context?._browser, size);
    await request('capture.setViewportSize', '', JSON.stringify(size));
    viewportState.set(page, { width: size.width, height: size.height });
    await page._context?._browser?._shared?.setViewport(page, size);
  };
  // Another client of a shared browser changed it. Chromium keeps one override
  // for each session, so apply the same size to this one.
  page._adoptViewport = async size => {
    const current = viewportState.get(page);
    if (current?.width === size.width && current.height === size.height) return;
    await request('capture.setViewportSize', '', JSON.stringify(size));
    viewportState.set(page, size);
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
