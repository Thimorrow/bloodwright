// The native scheduler owns outcomes. The host contributes metadata via files in
// a private, per-project directory, separate from user output and worker pipes.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileHash } from './test-artifacts.js';

function recordPath(dir, ...key) {
  return join(dir, fileHash(JSON.stringify(key)) + '.json');
}

function readRecord(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function testId(project, path, titles, repeat) {
  const file = relative(project.testDir, path).replaceAll('\\', '/');
  const suffix = repeat ? ' (repeat:' + repeat + ')' : '';
  const key = '[project=' + project.id + ']' + [file, ...titles].join('\x1e') + suffix;
  return fileHash(file).slice(0,20) + '-' + fileHash(key).slice(0,20);
}

export function writeCatalog(dir, path, registry) {
  const catalog = Object.create(null);
  for (const [title, entry] of registry) {
    catalog[title] = {
      title:entry.title, location:entry.location,
      groups:entry.scopes.filter(s => s.title).map(s => ({title:s.title, location:s.location})),
      tags:[...entry.scopes, entry].flatMap(s => s.tags),
      annotations:[...entry.scopes, entry].flatMap(s => s.annotations),
    };
  }
  writeFileSync(recordPath(dir, path), JSON.stringify(catalog));
}

export function writeAttempt(dir, info, engine, title, result, initialEnv) {
  const {file, repeatEachIndex, retry, workerIndex, parallelIndex, timeout, expectedStatus, annotations} = info;
  const attachments = info.attachments.map(item => ({...item, body:item.body?.toString('base64')}));
  const env = Object.create(null);
  if (initialEnv) for (const key of new Set([...Object.keys(initialEnv), ...Object.keys(process.env)]))
    if (initialEnv[key] !== process.env[key]) env[key] = process.env[key] ?? null;
  const errors = result.errors.map(error => ({message:String(error), stack:error?.stack}));
  writeFileSync(recordPath(dir, file, engine, title, repeatEachIndex, retry), JSON.stringify({
    env, workerIndex, parallelIndex, timeout, expectedStatus, annotations, attachments, errors,
    startTime:new Date(info._startedAt), steps:info._steps,
  }), {mode:0o600});
}

export function collectResults(dir, specs, entry) {
  const catalogs = new Map();
  for (const spec of specs) {
    if (!catalogs.has(spec.path)) catalogs.set(spec.path, readRecord(recordPath(dir, spec.path)));
    const catalog = catalogs.get(spec.path);
    if (catalog && Object.hasOwn(catalog, spec.title)) {
      const item = catalog[spec.title];
      spec.id = testId(entry.project, spec.path, [...item.groups.map(s => s.title), item.title], spec.repeat);
      spec.location = item.location;
      spec.tags = item.tags;
      // Preserve the compact --json title while supplying describe boundaries to reporters.
      Object.defineProperty(spec, 'definition', {value:item});
    }
    for (const attempt of spec.attempts ?? []) {
      const record = readRecord(recordPath(dir, spec.path, spec.browser, spec.title, spec.repeat ?? 0, attempt.retry));
      if (!record) continue; // e.g. a hard process timeout before fixture teardown
      const {env, ...details} = record;
      Object.assign(entry.env, env);
      Object.assign(attempt, details);
    }
  }
}
