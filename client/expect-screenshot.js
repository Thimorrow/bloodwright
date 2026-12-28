import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, inflateSync, deflateSync } from 'node:zlib';
import pixelmatch from './third_party/pixelmatch.js';
import ssimCie94 from './third_party/ssim-cie94.js';
import { decodeImage } from './image-decoder.js';
import { documentReplaced } from './bindings.js';
import { runLocatorHandlers } from './locator-handlers.js';
import { TimeoutError } from './errors.js';
import { missingNegated, missingSnapshot, negatedMatch, readSnapshot, snapshotArtifacts, snapshotMode, snapshotsIgnored, writeSnapshot } from './snapshot-baseline.js';
import { snapshotTarget } from './snapshot-name.js';
import { screenshotExtension } from './test-artifacts.js';

const signature = Buffer.from([137,80,78,71,13,10,26,10]);
const screenshotTypes = {'.png':'image/png', '.webp':'image/webp'};
const screenshotCaptureOptions = new Set([
  'animations', 'caret', 'clip', 'fullPage', 'mask', 'maskColor',
  'omitBackground', 'scale', 'style', 'timeout',
]);

// Browser screenshots are non-interlaced, 8-bit RGB or RGBA. Baselines from
// other tools can also be gray. Decode only these formats, with a bound on
// both the output image and the DEFLATE data.
const channelsByColorType = {0:1, 2:3, 4:2, 6:4};
function decodePNG(bytes, role) {
  if (!bytes.subarray(0, 8).equals(signature)) throw Error('Could not decode ' + role + ' image as PNG.');
  let width, height, channels;
  const data = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length))
      throw Error('Invalid PNG checksum');
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (!width || !height || width * height > 32_000_000 || body[8] !== 8 ||
          !channelsByColorType[body[9]] || body[10] || body[11] || body[12])
        throw Error('Unsupported PNG format or dimensions');
      channels = channelsByColorType[body[9]];
    } else if (kind === 'IDAT') data.push(body);
    else if (kind === 'IEND') break;
    offset += 12 + length;
  }
  if (!channels) throw Error('Missing PNG header');
  const stride = width * channels + 1;
  const raw = inflateSync(Buffer.concat(data), {maxOutputLength: stride * height});
  if (raw.length !== stride * height) throw Error('Incomplete PNG');
  const rgba = Buffer.alloc(width * height * 4, 255);
  let target = 0;
  for (let row = 0; row < raw.length; row += stride) {
    const filter = raw[row];
    if (filter > 4) throw Error('Invalid PNG filter');
    for (let i = row + 1; i < row + stride; ++i) {
      const left = i > row + channels ? raw[i - channels] : 0;
      const up = row ? raw[i - stride] : 0;
      const corner = row && i > row + channels ? raw[i - stride - channels] : 0;
      if (filter === 1) raw[i] += left;
      if (filter === 2) raw[i] += up;
      if (filter === 3) raw[i] += (left + up) >> 1;
      if (filter === 4) {
        const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
        raw[i] += a <= b && a <= c ? left : b <= c ? up : corner;
      }
      const channel = (i - row - 1) % channels;
      if (channels > 2) rgba[target + channel] = raw[i];
      else if (channel) rgba[target + 3] = raw[i];
      else rgba.fill(raw[i], target, target + 3);
      if (channel === channels - 1) target += 4;
    }
  }
  return {width, height, rgba};
}

function pngChunk(name, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), 8 + data.length);
  return chunk;
}

function encodePNG(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; ++y) rgba.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([signature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

function pad({width, height, rgba}, size) {
  const result = Buffer.alloc(size.width * size.height * 4);
  for (let y = 0; y < height; ++y) rgba.copy(result, y * size.width * 4, y * width * 4, (y + 1) * width * 4);
  return result;
}

// Like upstream, ssim-cie94 has a fixed color tolerance and ignores threshold.
const comparators = {
  pixelmatch,
  'ssim-cie94':(expected, actual, difference, width, height) => ssimCie94(expected, actual, difference, width, height),
};

function compareImages(expected, image, mime, comparator, threshold) {
  const decode = (bytes, role) => mime === 'image/png' ? decodePNG(bytes, role) : decodeImage(bytes, mime, role);
  const reference = decode(expected, 'expected'), actual = decode(image, 'actual');
  const size = {width:Math.max(reference.width, actual.width), height:Math.max(reference.height, actual.height)};
  const resized = reference.width !== actual.width || reference.height !== actual.height;
  const difference = Buffer.alloc(size.width * size.height * 4);
  const count = comparators[comparator](pad(reference, size), pad(actual, size), difference, size.width, size.height, {threshold});
  return {...size, count, difference, sizes:resized ? 'Expected an image ' + reference.width + 'px by ' + reference.height +
    'px, received ' + actual.width + 'px by ' + actual.height + 'px. ' : ''};
}

// The difference is always a PNG, whatever format the inputs have.
export function imageMismatch(expected, image, options, matcher, mime = 'image/png') {
  const {threshold, comparator, accepts} = imageTolerance(options, matcher);
  if (expected.equals(image)) return;
  const comparison = compareImages(expected, image, mime, comparator, threshold);
  const {count, width, height, difference, sizes} = comparison;
  const ratio = (Math.ceil(100 * count / (width * height)) / 100).toFixed(2);
  const pixels = accepts(comparison) ? '' : count + ' pixels (ratio ' + ratio + ' of all image pixels) are different.';
  if (sizes || pixels) return {message:sizes + pixels, image:encodePNG(width, height, difference)};
}

// Upstream accepts _comparator but does not declare it as public API.
export function imageTolerance({threshold = 0.2, maxDiffPixelRatio, maxDiffPixels, _comparator}, matcher) {
  const comparator = _comparator || 'pixelmatch';
  if (!Object.hasOwn(comparators, comparator))
    throw Error('Configuration specifies unknown comparator "' + comparator + '"');
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw TypeError('Expected ' + matcher + '.threshold to be a number between 0 and 1');
  if (maxDiffPixelRatio !== undefined &&
      (!Number.isFinite(maxDiffPixelRatio) || maxDiffPixelRatio < 0 || maxDiffPixelRatio > 1))
    throw TypeError('Expected ' + matcher + '.maxDiffPixelRatio to be a number between 0 and 1');
  if (maxDiffPixels !== undefined && (!Number.isFinite(maxDiffPixels) || maxDiffPixels < 0))
    throw TypeError('Expected ' + matcher + '.maxDiffPixels to be a non-negative finite number');
  return {threshold, comparator, accepts({width, height, count}) {
    const ratioLimit = maxDiffPixelRatio === undefined ? undefined : width * height * maxDiffPixelRatio;
    return count <= Math.min(maxDiffPixels ?? ratioLimit ?? 0, ratioLimit ?? Infinity);
  }};
}

const unstableMessage = 'Failed to take two consecutive stable screenshots.';
const abortReason = signal => signal.reason?.message ?? String(signal.reason);

// The driver cannot cancel a capture. Stop waiting for it instead. The page's
// screenshot queue still finishes it before the next one.
function untilAborted(promise, signal) {
  if (!signal) return promise;
  const {promise:aborted, reject} = Promise.withResolvers();
  const stop = () => reject(Error('operation was aborted: ' + abortReason(signal)));
  signal.addEventListener('abort', stop, {once:true});
  if (signal.aborted) stop();
  return Promise.race([promise, aborted]).finally(() => signal.removeEventListener('abort', stop));
}

// Accept the first match. Otherwise only judge an image after two consecutive
// captures agree, so a page that is still rendering is not a mismatch.
// A failure keeps the last differing images for the report.
async function capture(shoot, compare, reference, {isNot, timeout, signal, log}) {
  const deadline = timeout ? performance.now() + timeout : Infinity;
  const intervals = [0, 100, 250, 500];
  const last = {};
  const expired = () => new TimeoutError('Timeout ' + timeout + 'ms exceeded.');
  const next = async () => {
    for (;;) {
      const wait = intervals.shift() ?? 1000;
      if (performance.now() + wait >= deadline) throw expired();
      if (wait) log.push('waiting ' + wait + 'ms before taking screenshot');
      await untilAborted(delay(wait), signal);
      try {
        return await untilAborted(shoot(deadline === Infinity ? 0 : Math.max(1, deadline - performance.now())), signal);
      } catch (error) {
        // The driver only knows the time that was left for this capture.
        if (error instanceof TimeoutError) {
          log.push(error.message.replace(/^.*?ms exceeded\s*/, '') || 'taking screenshot');
          throw expired();
        }
        if (!documentReplaced(error)) throw error;
        log.push('failed to take screenshot - ' + error.message);
      }
    }
  };
  const differs = (expected, actual, previous) => {
    const mismatch = compare(expected, actual);
    if (!mismatch) return false;
    Object.assign(last, {actual, previous, mismatch});
    log.push(mismatch.message);
    return true;
  };
  try {
    log.push(reference ? 'verifying given screenshot expectation' : 'generating new stable screenshot expectation');
    if (isNot) {
      while (!compare(reference, await next()));
      return {accepted:true};
    }
    let actual = await next(), previous;
    if (reference && !differs(reference, actual)) return {accepted:true};
    do {
      previous = actual;
      actual = await next();
    } while (differs(previous, actual, previous));
    log.push('captured a stable screenshot');
    if (!reference) return {actual, stable:true};
    if (!differs(reference, actual)) return {accepted:true};
    return {...last, stable:true, reason:last.mismatch.message};
  } catch (error) {
    const timedOut = error instanceof TimeoutError;
    log.push(error.message);
    return {...last, error, timedOut, reason:timedOut && last.previous ? unstableMessage : error.message};
  }
}

export async function matchScreenshot(subject, name, isNot, options = {}, timeout) {
  const matcher = 'toHaveScreenshot';
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw TypeError('Expected object for toHaveScreenshot options');
  const {threshold = 0.2, maxDiffPixelRatio, maxDiffPixels, _comparator, stylePath, pathTemplate, signal, ...captureOptions} = options;
  for (const [key, value] of Object.entries(captureOptions)) {
    if (value !== undefined && !screenshotCaptureOptions.has(key))
      throw TypeError('Unsupported toHaveScreenshot option: ' + key);
  }
  const limits = {threshold, maxDiffPixelRatio, maxDiffPixels, _comparator};
  imageTolerance(limits, matcher);
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw TypeError('Expected toHaveScreenshot.signal to be an AbortSignal');
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a finite screenshot.timeout of at least zero');
  if (typeof subject?.screenshot !== 'function')
    throw TypeError('toHaveScreenshot can be only used with Page or Locator objects. It requires a Page or Locator.');
  const {test} = await import('./test.js');
  const info = test.info();
  if (snapshotsIgnored(info)) return;
  if (signal?.aborted) {
    const message = 'The assertion was aborted: ' + abortReason(signal);
    throw Object.assign(Error(message), {matcherResult:{name:matcher, pass:isNot, message}});
  }
  if (stylePath) {
    const styles = await Promise.all([stylePath].flat().map(path => readFile(path, 'utf8')));
    captureOptions.style = [...styles, captureOptions.style].filter(Boolean).join('\n');
  }
  const {parts, label} = snapshotTarget(info, name, screenshotExtension(info));
  const contentType = screenshotTypes[extname(label)];
  if (!contentType)
    throw TypeError(`Expected a WebP or PNG snapshot filename. Screenshot name "${parts.at(-1)}" must have a '.png' or '.webp' extension`);
  if (contentType === 'image/webp') captureOptions.type = 'webp';
  const {path, bytes} = readSnapshot(info, parts, 'screenshot');
  const mode = isNot ? 'none' : snapshotMode(info);
  if (bytes === undefined) {
    if (isNot) throw missingNegated(info, path, matcher);
    if (mode === 'none') {
      const message = "A snapshot doesn't exist at " + path + '.';
      throw Object.assign(Error(message), {matcherResult:{name:matcher, pass:false, expected:path, message}});
    }
  }
  const page = subject._page ?? subject;
  if (page._locatorHandlers?.size) {
    const deadline = timeout ? performance.now() + timeout : Infinity;
    await runLocatorHandlers(page, deadline, (log, reason) => {
      const callLog = log.length ? '\nCall log:\n  - ' + log.join('\n  - ') : '';
      return reason ? Error(reason + callLog) : new TimeoutError('Timeout ' + timeout + 'ms exceeded' + callLog);
    }, {signal});
  }
  const hideOverlays = run => page.screencast?._withoutOverlays ? page.screencast._withoutOverlays(run) : run();
  const shoot = remaining => subject.screenshot({animations:'disabled', caret:'hide', scale:'css', ...captureOptions, timeout:remaining});
  const compare = (expected, actual) => imageMismatch(expected, actual, limits, matcher, contentType);
  // "all" regenerates even a baseline that is within the tolerance.
  const reference = mode === 'all' ? undefined : bytes;
  const locator = subject.mainFrame ? '' : String(subject);
  const log = ['Expect "' + (isNot ? 'not ' : '') + matcher + '"' + (locator && ' ' + locator) + ' with timeout ' + timeout + 'ms'];
  if (reference) log.push('comparing against ' + path);
  const {accepted, stable, actual, previous, mismatch, error, timedOut, reason} =
    await hideOverlays(() => capture(shoot, compare, reference, {isNot, timeout, signal, log}));
  if (accepted) return;
  // Only a stable image can become a baseline.
  if (stable) {
    if (bytes === undefined) return missingSnapshot(info, path, actual, {name:matcher, label, contentType});
    if (mode === 'all' && bytes.equals(actual)) return;
    if (mode === 'all' || mode === 'changed') {
      writeSnapshot(path, actual);
      console.log(path + ' is re-generated, writing actual.');
      return;
    }
  }
  const result = {name:matcher, pass:isNot, expected:path, log, timeout:timedOut ? timeout : undefined};
  const lines = [];
  if (isNot && timedOut) lines.push(negatedMatch('Screenshot').trimEnd());
  else {
    lines.push('expect(' + (locator ? 'locator' : 'page') + ').' + (isNot ? 'not.' : '') + matcher + '(expected) failed', '');
    if (locator) lines.push('Locator: ' + locator);
    if (timedOut) lines.push('Timeout: ' + timeout + 'ms');
    if (bytes !== undefined && (mode === 'all' || mode === 'changed')) lines.push('  Failed to re-generate expected.');
    lines.push(reason.replace(/^(?=.+$)/gm, '  '));
  }
  if (!isNot) {
    const artifacts = snapshotArtifacts(info, label, contentType);
    if (reference) {
      artifacts.expected(path, reference);
      lines.push('', 'Expected: ' + path);
    }
    if (previous) artifacts.write('-previous', previous);
    if (actual) lines.push('Received: ' + (result.actual = artifacts.write('-actual', actual)));
    if (mismatch) lines.push('Diff:     ' + (result.diff = artifacts.write('-diff', mismatch.image)));
    result.attachments = artifacts.attachments;
  }
  lines.push('', 'Call log:', ...log.map(line => '  - ' + line));
  result.message = lines.join('\n') + '\n';
  throw Object.assign(Error(result.message, error && {cause:error}), {matcherResult:result});
}
