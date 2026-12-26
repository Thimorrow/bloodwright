import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, inflateSync, deflateSync } from 'node:zlib';
import pixelmatch from './third_party/pixelmatch.js';
import { runLocatorHandlers } from './locator-handlers.js';
import { TimeoutError } from './errors.js';
import { missingNegated, missingSnapshot, negatedMatch, readSnapshot, snapshotArtifacts, snapshotMode, snapshotsIgnored, writeSnapshot } from './snapshot-baseline.js';
import { snapshotTarget } from './snapshot-name.js';

const signature = Buffer.from([137,80,78,71,13,10,26,10]);
const screenshotCaptureOptions = new Set([
  'animations', 'caret', 'clip', 'fullPage', 'mask', 'maskColor',
  'omitBackground', 'scale', 'style', 'timeout',
]);

// Browser screenshots are non-interlaced, 8-bit RGB or RGBA. Baselines from
// other tools can also be gray. Decode only these formats, with a bound on
// both the output image and the DEFLATE data.
const channelsByColorType = {0:1, 2:3, 4:2, 6:4};
function decodePNG(bytes) {
  if (!bytes.subarray(0, 8).equals(signature)) throw Error('Expected PNG data');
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

function comparePNG(expected, image, threshold) {
  const reference = decodePNG(expected), actual = decodePNG(image);
  const size = {width:Math.max(reference.width, actual.width), height:Math.max(reference.height, actual.height)};
  const resized = reference.width !== actual.width || reference.height !== actual.height;
  const difference = Buffer.alloc(size.width * size.height * 4);
  const count = pixelmatch(pad(reference, size), pad(actual, size), difference, size.width, size.height, {threshold});
  return {...size, count, difference, sizes:resized ? 'Expected an image ' + reference.width + 'px by ' + reference.height +
    'px, received ' + actual.width + 'px by ' + actual.height + 'px. ' : ''};
}

export function imageMismatch(expected, image, options, matcher) {
  const {threshold, accepts} = imageTolerance(options, matcher);
  if (expected.equals(image)) return;
  const comparison = comparePNG(expected, image, threshold);
  const {count, width, height, difference, sizes} = comparison;
  const ratio = (Math.ceil(100 * count / (width * height)) / 100).toFixed(2);
  const pixels = accepts(comparison) ? '' : count + ' pixels (ratio ' + ratio + ' of all image pixels) are different.';
  if (sizes || pixels) return {message:sizes + pixels, image:encodePNG(width, height, difference)};
}

export function imageTolerance({threshold = 0.2, maxDiffPixelRatio, maxDiffPixels}, matcher) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
    throw TypeError('Expected ' + matcher + '.threshold to be a number between 0 and 1');
  if (maxDiffPixelRatio !== undefined &&
      (!Number.isFinite(maxDiffPixelRatio) || maxDiffPixelRatio < 0 || maxDiffPixelRatio > 1))
    throw TypeError('Expected ' + matcher + '.maxDiffPixelRatio to be a number between 0 and 1');
  if (maxDiffPixels !== undefined && (!Number.isFinite(maxDiffPixels) || maxDiffPixels < 0))
    throw TypeError('Expected ' + matcher + '.maxDiffPixels to be a non-negative finite number');
  return {threshold, accepts({width, height, count}) {
    const ratioLimit = maxDiffPixelRatio === undefined ? undefined : width * height * maxDiffPixelRatio;
    return count <= Math.min(maxDiffPixels ?? ratioLimit ?? 0, ratioLimit ?? Infinity);
  }};
}

// Accept the first match. Otherwise only judge an image after two consecutive
// captures agree, so a page that is still rendering is not a mismatch.
async function capture(take, matches, isNot, timeout) {
  const deadline = timeout ? performance.now() + timeout : Infinity;
  const intervals = [0, 100, 250, 500];
  const next = async () => {
    await delay(intervals.shift() ?? 1000);
    return take(deadline === Infinity ? 0 : Math.max(1, deadline - performance.now()));
  };
  let actual = await next(), previous;
  if (matches && matches(actual) !== isNot) return {actual, accepted:true};
  for (;;) {
    if (performance.now() + (intervals[0] ?? 1000) >= deadline) return {actual, previous, unstable:!isNot};
    previous = actual;
    actual = await next();
    if (isNot) {
      if (!matches(actual)) return {actual, accepted:true};
    } else if (!imageMismatch(previous, actual, {}, 'toHaveScreenshot'))
      return {actual, accepted:Boolean(matches?.(actual))};
  }
}

export async function matchScreenshot(subject, name, isNot, options = {}, timeout) {
  const matcher = 'toHaveScreenshot';
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw TypeError('Expected object for toHaveScreenshot options');
  const {threshold = 0.2, maxDiffPixelRatio, maxDiffPixels, stylePath, pathTemplate, ...captureOptions} = options;
  for (const [key, value] of Object.entries(captureOptions)) {
    if (value !== undefined && !screenshotCaptureOptions.has(key))
      throw TypeError('Unsupported toHaveScreenshot option: ' + key);
  }
  const limits = {threshold, maxDiffPixelRatio, maxDiffPixels};
  imageTolerance(limits, matcher);
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a finite screenshot.timeout of at least zero');
  if (typeof subject?.screenshot !== 'function')
    throw TypeError('toHaveScreenshot requires a Page or Locator');
  const {test} = await import('./test.js');
  const info = test.info();
  if (snapshotsIgnored(info)) return;
  if (stylePath) {
    const styles = await Promise.all([stylePath].flat().map(path => readFile(path, 'utf8')));
    captureOptions.style = [...styles, captureOptions.style].filter(Boolean).join('\n');
  }
  const {parts, label} = snapshotTarget(info, name);
  if (extname(label) !== '.png') throw TypeError('Expected a PNG snapshot filename');
  const {path, bytes:reference} = readSnapshot(info, parts, 'screenshot');
  const mode = isNot ? 'none' : snapshotMode(info);
  if (reference === undefined) {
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
    });
  }
  const take = remaining => subject.screenshot({animations:'disabled', caret:'hide', scale:'css', ...captureOptions, timeout:remaining});
  // "all" regenerates even a baseline that is within the tolerance.
  const matches = reference && mode !== 'all' ? image => !imageMismatch(reference, image, limits, matcher) : undefined;
  const {actual, previous, accepted, unstable} = await capture(take, matches, isNot, timeout);
  if (accepted) return;
  const contentType = 'image/png';
  if (!unstable && !isNot) {
    if (reference === undefined) return missingSnapshot(info, path, actual, {name:matcher, label, contentType});
    if (mode === 'all' && reference.equals(actual)) return;
    if (mode === 'all' || mode === 'changed') {
      writeSnapshot(path, actual);
      console.log(path + ' is re-generated, writing actual.');
      return;
    }
  }
  const mismatch = reference && imageMismatch(reference, actual, limits, matcher);
  const target = subject.mainFrame ? 'page' : 'locator';
  const message = isNot ? negatedMatch('Screenshot') : 'expect(' + target + ').toHaveScreenshot(expected) failed\n\n  ' +
    [mismatch?.message, unstable && 'Failed to take two consecutive stable screenshots.'].filter(Boolean).join('\n  ') + '\n';
  const result = {name:matcher, pass:isNot, expected:path, message, log:['comparing against ' + path]};
  if (!isNot) {
    const artifacts = snapshotArtifacts(info, label, contentType);
    if (reference) artifacts.expected(path, reference);
    if (unstable && previous) artifacts.write('-previous', previous);
    result.actual = artifacts.write('-actual', actual);
    if (mismatch) result.diff = artifacts.write('-diff', mismatch.image);
    result.attachments = artifacts.attachments;
  }
  throw Object.assign(Error(message), {matcherResult:result});
}
