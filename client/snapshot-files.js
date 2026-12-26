import {
  closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, writeFileSync,
} from 'node:fs';
import { extname, join, resolve } from 'node:path';
import * as util from 'node:util';
import { comparePNG, imageTolerance } from './expect-screenshot.js';
import { anonymousSnapshotName } from './snapshot-name.js';
import { getActiveTestContext } from './test.js';

const matcher = 'toMatchSnapshot';

function snapshotExtension(value) {
  if (typeof value === 'string') return '.txt';
  if (value.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return '.png';
  if (value.subarray(0, 3).toString('hex') === 'ffd8ff') return '.jpg';
  if (value.toString('latin1', 0, 4) === 'RIFF' && value.toString('latin1', 8, 12) === 'WEBP')
    return '.webp';
  return '.dat';
}

function nameParts(name) {
  const parts = Array.isArray(name) ? [...name] : [name];
  if (!parts.length || parts.some(part => typeof part !== 'string' || !part.trim() ||
      /[\x00-\x1f\x7f/\\:*?"<>|]|[. ]$/.test(part)))
    throw new TypeError('Expected a snapshot filename or an array of relative path segments');
  return parts;
}

function withSuffix(filename, suffix, extension = extname(filename)) {
  return filename.slice(0, filename.length - extname(filename).length) + suffix + extension;
}

function readSnapshot(info, parts) {
  const filename = parts.at(-1);
  const folders = parts.slice(0, -1);
  const root = resolve(info.file + '-snapshots');
  const project = (info.project?.name ?? '').replace(/[^\p{L}\p{N}_-]+/gu, '-');
  const directory = join(root, ...folders);
  const shared = join(directory, filename);
  const preferred = project ? join(directory, withSuffix(filename, '-' + project)) : shared;

  let folder = root;
  for (const segment of ['', ...folders]) {
    folder = join(folder, segment);
    const stat = lstatSync(folder, {throwIfNoEntry: false});
    if (!stat) return {path: preferred};
    if (!stat.isDirectory()) throw new Error('Expected a regular snapshot directory: ' + folder);
  }

  for (const path of project ? [preferred, shared] : [preferred]) {
    const stat = lstatSync(path, {throwIfNoEntry: false});
    if (!stat) continue;
    if (!stat.isFile()) throw new Error('Expected a regular snapshot file: ' + path);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error('Expected a regular snapshot file: ' + path);
      return {path, bytes: readFileSync(fd)};
    } finally {
      closeSync(fd);
    }
  }
  return {path: preferred};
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
    ...changes.map(([kind, line]) => (kind === 1 ? '-' : kind === -1 ? '+' : ' ') + line),
  ].join('\n');
}

function writeArtifacts(info, filename, received, snapshot, diff, contentType) {
  // A fresh directory keeps repeated or parallel assertions from sharing output files.
  const directory = mkdtempSync(info.outputPath('snapshot-'));
  const attachments = [];
  const attach = (name, path, contentType) => {
    const attachment = {name, path, contentType};
    info.attach(name, {path, contentType});
    attachments.push(attachment);
  };
  const actualName = withSuffix(filename, '-actual');
  const actual = join(directory, actualName);
  writeFileSync(actual, received, {flag: 'wx'});
  if (snapshot.bytes !== undefined) attach(withSuffix(filename, '-expected'), snapshot.path, contentType);
  attach(actualName, actual, contentType);
  if (diff === undefined) return {actual, attachments};

  const diffName = withSuffix(filename, '-diff', '.txt');
  const diffPath = join(directory, diffName);
  writeFileSync(diffPath, diff + '\n', {flag: 'wx'});
  attach(diffName, diffPath, 'text/plain');
  return {actual, diff: diffPath, attachments};
}

export function matchSnapshot(value, name, isNot, message, options = {}) {
  const info = getActiveTestContext()?.info;
  if (!info?.file || typeof info.outputPath !== 'function')
    throw new Error('toMatchSnapshot() must be called during the test');
  const text = typeof value === 'string';
  if (!text && !Buffer.isBuffer(value)) throw new TypeError('Expected a string or Buffer for toMatchSnapshot()');
  if (name && typeof name === 'object' && !Array.isArray(name)) {
    const {name: supplied, ...comparison} = name;
    name = supplied;
    options = comparison;
  }
  const parts = nameParts(name === undefined ? anonymousSnapshotName(info, snapshotExtension(value)) : name);
  const snapshot = readSnapshot(info, parts);
  const received = text ? Buffer.from(value) : value;
  const expected = text && snapshot.bytes ? withoutFinalNewline(snapshot.bytes) : snapshot.bytes;
  const comparable = text ? withoutFinalNewline(received) : received;

  if (!options || typeof options !== 'object' || Array.isArray(options)) throw TypeError('Expected snapshot options');
  const png = !text && extname(parts.at(-1)).toLowerCase() === '.png';
  for (const key of Object.keys(options))
    if (!png || !['threshold', 'maxDiffPixels', 'maxDiffPixelRatio'].includes(key))
      throw TypeError('Unsupported snapshot option: ' + key);
  const missing = expected === undefined;
  const mime = {'.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp'}[extname(parts.at(-1)).toLowerCase()];
  if (!text && mime && !missing && info._referenceImageComparator) {
    const mismatch = info._referenceImageComparator(mime)(received, expected, options);
    if (!!mismatch === isNot) return;
    throw Error('toMatchSnapshot failed for ' + snapshot.path + '. ' + (mismatch?.errorMessage ?? 'The images are identical'));
  }
  if (png) {
    if (missing) throw Error('ENOENT: A snapshot does not exist at ' + snapshot.path);
    const tolerance = imageTolerance(options, matcher);
    const comparison = comparePNG(expected, received, tolerance.threshold);
    const {count} = comparison;
    const pass = tolerance.accepts(comparison);
    if (pass !== isNot) return;
    const detail = count ? count + ' pixels are different' : 'The images are identical';
    const error = Error((message ? message + '\n' : '') + 'toMatchSnapshot failed for ' + snapshot.path + '. ' + detail + '.');
    error.matcherResult = {name:matcher, expected:snapshot.path, pass, message:error.message};
    throw error;
  }
  if (!missing && expected.equals(comparable) !== isNot) return;

  let detail;
  let diff;
  if (missing) {
    detail = "A snapshot doesn't exist at " + snapshot.path;
  } else if (isNot) {
    detail = 'Expected result should be different from the actual one.';
  } else {
    diff = text ? textDiff(expected, comparable) :
      'Buffers differ (' + expected.length + ' expected bytes, ' + received.length + ' received bytes).';
    detail = diff.length > 16_000 ? diff.slice(0, 16_000) + '\nSee the attached diff for more.' : diff;
  }

  const artifacts = isNot ? {} : writeArtifacts(info, parts.at(-1), received, snapshot, diff,
    text ? 'text/plain' : 'application/octet-stream');
  const header = `expect(${text ? 'string' : 'Buffer'}).${isNot ? 'not.' : ''}${matcher}(${JSON.stringify(name)}) failed`;
  const lines = [header, '', detail, '', 'Expected: ' + snapshot.path];
  if (artifacts.actual) lines.push('Received: ' + artifacts.actual);
  if (artifacts.diff) lines.push('Diff: ' + artifacts.diff);
  if (message) lines.unshift(message, '');
  const error = new Error(lines.join('\n'));
  error.matcherResult = {name: matcher, pass: isNot, expected: snapshot.path, ...artifacts, message: error.message};
  throw error;
}
