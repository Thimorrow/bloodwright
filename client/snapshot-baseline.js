import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { snapshotFile, snapshotTemplate } from './test-artifacts.js';
import { withSuffix } from './snapshot-name.js';

export function readRegular(path) {
  const stat = lstatSync(path, {throwIfNoEntry: false});
  if (!stat) return;
  if (!stat.isFile()) throw new Error('Expected a regular snapshot file: ' + path);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error('Expected a regular snapshot file: ' + path);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function readSnapshot(info, parts, kind = 'snapshot') {
  const preferred = snapshotFile(info, [...parts, {kind}]);
  // A custom template names exactly one file.
  if (snapshotTemplate(info, kind)) return {path: preferred, bytes: readRegular(preferred)};
  const root = resolve(info.snapshotDir ?? info.file + '-snapshots');
  const folders = parts.slice(0, -1);
  // Older suites store project-only and shared baselines. Prefer snapshotPath
  // even when an older baseline still exists alongside it.
  const shared = join(root, ...parts);
  const project = (info.project?.name ?? '').replace(/[^\p{L}\p{N}_-]+/gu, '-');
  const ext = extname(shared);
  const legacy = project ? shared.slice(0, shared.length - ext.length) + '-' + project + ext : shared;

  let folder = root;
  for (const segment of ['', ...folders]) {
    folder = join(folder, segment);
    const stat = lstatSync(folder, {throwIfNoEntry: false});
    if (!stat) return {path: preferred};
    if (!stat.isDirectory()) throw new Error('Expected a regular snapshot directory: ' + folder);
  }

  for (const path of new Set([preferred, legacy, shared])) {
    const bytes = readRegular(path);
    if (bytes) return {path, bytes};
  }
  return {path: preferred};
}

// Only the public CLI selects a mode. Direct API use and the pinned upstream
// checkout must never gain new baselines.
export const snapshotMode = info => info.config?.updateSnapshots ?? process.env.BLOOD_UPDATE_SNAPSHOTS ?? 'none';
export const snapshotsIgnored = info => info?.project?.ignoreSnapshots ?? process.env.BLOOD_IGNORE_SNAPSHOTS === '1';

export function writeSnapshot(path, bytes) {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, bytes, {flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW});
}

// Baselines and results already have their final location. Attach the files
// themselves instead of the copies made by testInfo.attach().
export function snapshotArtifacts(info, label, contentType) {
  const attachments = [];
  const output = suffix => join(info.outputPath(), withSuffix(label, suffix));
  const attach = (suffix, path) => {
    const attachment = {name:withSuffix(label, suffix), path, contentType};
    info.attachments.push(attachment);
    attachments.push(attachment);
  };
  return {
    attachments,
    // Keep a copy with the results, so that their folder is complete.
    expected(path, bytes) {
      if (bytes) writeSnapshot(output('-expected'), bytes);
      attach('-expected', path);
    },
    write(suffix, bytes) {
      const path = output(suffix);
      writeSnapshot(path, bytes);
      attach(suffix, path);
      return path;
    },
  };
}

// Returns when the update mode accepts the new baseline.
export function missingSnapshot(info, path, bytes, {name, label, contentType}) {
  const mode = snapshotMode(info);
  const artifacts = snapshotArtifacts(info, label, contentType);
  if (mode !== 'none') {
    writeSnapshot(path, bytes);
    artifacts.expected(path);
  }
  const actual = artifacts.write('-actual', bytes);
  const message = "A snapshot doesn't exist at " + path + (mode === 'none' ? '.' : ', writing actual.');
  if (mode !== 'none' && mode !== 'default') { console.log(message); return; }
  const error = Object.assign(new Error(message), {
    matcherResult:{name, pass:false, expected:path, actual, attachments:artifacts.attachments, message},
  });
  if (mode === 'default') {
    // Create all missing baselines in one run. A retry would find the new
    // file and hide that nobody has reviewed it yet.
    info._hasNonRetriableError = true;
    Object.defineProperty(error, '_soft', {value:true});
  }
  throw error;
}

export const negatedMatch = kind => kind + ' comparison failed:\n\n  Expected result should be different from the actual one.\n';

export function missingNegated(info, path, name) {
  const message = "A snapshot doesn't exist at " + path +
    (snapshotMode(info) === 'none' ? '.' : ', matchers using ".not" won\'t write them automatically.');
  return Object.assign(new Error(message), {matcherResult:{name, pass:true, expected:path, message}});
}
