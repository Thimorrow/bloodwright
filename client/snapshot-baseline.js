import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { snapshotFile } from './test-artifacts.js';

export function readSnapshot(info, parts, kind = 'snapshot') {
  const root = resolve(info.snapshotDir ?? info.file + '-snapshots');
  const preferred = snapshotFile(info, [...parts, {kind}]);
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
