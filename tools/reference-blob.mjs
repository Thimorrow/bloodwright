// Keep the shared event codec responsible for validation and replay.
import { mergeBlobs as replay, writeBlob as encode } from '../client/project-blob.mjs';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';
import { createRequire } from 'node:module';
export { cases } from '../client/project-blob.mjs';

const require = createRequire(new URL('../bench/package.json', import.meta.url));

// Only rewrite archives generated here or already checked by the shared
// reader. Never extract an archive entry to a path supplied by the archive.
async function rewrite(source, target, transform) {
  const {ZipFile} = require('playwright-core/lib/coreBundle').utils;
  const {yazl} = require('playwright-core/lib/utilsBundle');
  const input = new ZipFile(source);
  try {
    const events = (await input.read('report.jsonl')).toString().trimEnd().split('\n').map(line => JSON.parse(line));
    if (!transform(events)) return false;
    const output = new yazl.ZipFile();
    for (const name of await input.entries())
      if (name !== 'report.jsonl') output.addBuffer(await input.read(name), name);
    output.addBuffer(Buffer.from(events.map(event => JSON.stringify(event)).join('\n') + '\n'), 'report.jsonl');
    const done = pipeline(output.outputStream, createWriteStream(target, {flags:'wx'}));
    output.end();
    await done;
    return true;
  } finally { input.close(); }
}

export async function writeBlob(file, report, local) {
  // The default output follows the nearest package within the fixture.
  const root = report.config.rootDir;
  if (file === join(root, 'blob-report', 'report.zip') && local) {
    const boundary = local('.');
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(local(join(dir, 'package.json')))) {
        file = local(join(dir, 'blob-report', 'report.zip'));
        break;
      }
      if (dir === boundary) break;
    }
  }
  await mkdir(dirname(file), {recursive:true});
  const dir = await mkdtemp(join(dirname(file), '.blob-'));
  try {
    const target = join(dir, 'report.zip');
    const source = join(dir, 'source.zip');
    await encode(source, report, local);
    await rewrite(source, target, events => {
      events[0].params.userAgent = require('playwright-core/lib/coreBundle').getUserAgent();
      return true;
    });
    await rename(target, file);
  } finally { await rm(dir, {recursive:true, force:true}); }
}

function upgrade(events) {
  const metadata = events[0];
  if (metadata.method !== 'onBlobReportMetadata' || metadata.params.version !== 1) return false;
  metadata.params.version = 2;
  function suite({suites, tests, ...fields}) {
    return {...fields, entries:[...tests, ...suites.map(suite)]};
  }
  for (const {method, params} of events)
    if (method === 'onProject') params.project.suites = params.project.suites.map(suite);
  return true;
}

export async function mergeBlobs(files, outputDir) {
  if (!files.length && outputDir) {
    return {config:{rootDir:outputDir, workers:0, projects:[]}, suites:[],
      errors:[{message:'No report files found in ' + outputDir}], stdout:[], stderr:[],
      stats:{expected:0, unexpected:0, skipped:0, flaky:0, duration:0, startTime:new Date().toISOString()}};
  }
  try {
    return await replay(files, outputDir);
  } catch (error) {
    if (files.length !== 1 || error.message !== 'Incomplete or unsupported blob report') throw error;
    const dir = await mkdtemp(join(tmpdir(), 'blood-legacy-'));
    try {
      const target = join(dir, 'report.zip');
      if (!await rewrite(files[0], target, upgrade)) throw error;
      return await replay([target], outputDir);
    } finally { await rm(dir, {recursive:true, force:true}); }
  }
}
