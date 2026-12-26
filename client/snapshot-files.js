import { extname } from 'node:path';
import * as util from 'node:util';
import { missingNegated, missingSnapshot, negatedMatch, readSnapshot, snapshotArtifacts, snapshotMode, snapshotsIgnored, writeSnapshot } from './snapshot-baseline.js';
import { imageMismatch, imageTolerance } from './expect-screenshot.js';
import { snapshotTarget } from './snapshot-name.js';
import { getActiveTestContext } from './test.js';

const matcher = 'toMatchSnapshot';
const colors = {stream:process.stderr};
const images = {'.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp'};

function valueExtension(value) {
  if (typeof value === 'string') return '.txt';
  if (value.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
  if (value.subarray(0, 3).toString('hex') === 'ffd8ff') return '.jpg';
  if (value.toString('latin1', 0, 4) === 'RIFF' && value.toString('latin1', 8, 12) === 'WEBP')
    return '.webp';
  return '.dat';
}

function withoutFinalNewline(bytes) {
  return bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes;
}

function textDiff(expected, received) {
  const summary = 'Text snapshots differ (' + expected.length + ' expected bytes, ' + received.length + ' received bytes).';
  if (expected.length + received.length > 200_000) return summary;
  const before = expected.toString('utf8').split('\n');
  const after = received.toString('utf8').split('\n');
  if (!util.diff || before.length + after.length > 2_000) return summary;
  const changes = util.diff(before, after);
  return [summary, '--- Expected', '+++ Received',
    ...changes.map(([kind, line]) => kind === 1 ? util.styleText('green', '-' + line, colors) :
      kind === -1 ? util.styleText('red', '+' + line, colors) : ' ' + line),
  ].join('\n');
}

// Undefined means equal.
function compare(info, received, expected, mime, options) {
  if (typeof received === 'string') {
    const text = withoutFinalNewline(Buffer.from(received)), reference = withoutFinalNewline(expected);
    if (reference.equals(text)) return;
    return {message:textDiff(reference, text)};
  }
  if (expected.equals(received)) return;
  if (mime === 'image/png') return imageMismatch(expected, received, options, matcher);
  if (mime && info._referenceImageComparator) {
    const mismatch = info._referenceImageComparator(mime)(received, expected, options);
    return mismatch && {message:mismatch.errorMessage, image:mismatch.diff?.()};
  }
  return {message:'Buffers differ (' + expected.length + ' expected bytes, ' + received.length + ' received bytes).'};
}

export function matchSnapshot(value, name, isNot, message, options = {}) {
  const info = getActiveTestContext()?.info;
  if (!info?.file || typeof info.outputPath !== 'function')
    throw new Error('toMatchSnapshot() must be called during the test');
  if (value instanceof Promise)
    throw new Error('An unresolved Promise was passed to toMatchSnapshot(), make sure to resolve it by adding await to it.');
  const text = typeof value === 'string';
  if (!text && !Buffer.isBuffer(value)) throw new TypeError('Expected a string or Buffer for toMatchSnapshot()');
  if (snapshotsIgnored(info)) return;
  if (name && typeof name === 'object' && !Array.isArray(name)) {
    const {name: supplied, ...comparison} = name;
    name = supplied;
    options = comparison;
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw TypeError('Expected snapshot options');
  options = {...info.project?.expect?.toMatchSnapshot, ...options};
  for (const key of Object.keys(options))
    if (!['threshold', 'maxDiffPixels', 'maxDiffPixelRatio'].includes(key))
      throw TypeError('Unsupported snapshot option: ' + key);
  imageTolerance(options, matcher);
  const {parts, label} = snapshotTarget(info, name, valueExtension(value));
  const mime = images[extname(label).toLowerCase()];
  const contentType = mime ?? (text ? 'text/plain' : 'application/octet-stream');
  const {path, bytes:expected} = readSnapshot(info, parts);

  if (expected === undefined) {
    if (isNot) throw missingNegated(info, path, matcher);
    return missingSnapshot(info, path, value, {name:matcher, label, contentType});
  }
  const mode = isNot ? 'none' : snapshotMode(info);
  // "all" also replaces a baseline that is only within the tolerance.
  if (mode === 'all' && !expected.equals(Buffer.from(value))) {
    writeSnapshot(path, value);
    console.log(path + ' is not the same, writing actual.');
    return;
  }
  const mismatch = compare(info, value, expected, mime, options);
  if (!!mismatch === isNot) return;
  if (mode === 'changed') {
    writeSnapshot(path, value);
    console.log(path + ' does not match, writing actual.');
    return;
  }

  const result = {name:matcher, pass:isNot, expected:path};
  const lines = [];
  if (isNot) lines.push(negatedMatch(mime ? 'Screenshot' : 'Snapshot'), 'Expected: ' + path);
  else {
    const detail = mismatch.message.length > 16_000 ? mismatch.message.slice(0, 16_000) + '\n…' : mismatch.message;
    lines.push(`expect(${text ? 'string' : 'Buffer'}).${matcher}(expected) failed`, '', detail.replace(/^(?=.+$)/gm, '  '), '');
    const artifacts = snapshotArtifacts(info, label, contentType);
    artifacts.expected(path, expected);
    result.actual = artifacts.write('-actual', value);
    lines.push('Expected: ' + path, 'Received: ' + result.actual);
    if (mismatch.image) lines.push('Diff:     ' + (result.diff = artifacts.write('-diff', mismatch.image)));
    result.attachments = artifacts.attachments;
  }
  if (message) lines.unshift(message, '');
  const error = new Error(lines.join('\n'));
  error.matcherResult = {...result, message:error.message};
  throw error;
}
