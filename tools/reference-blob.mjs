// Keep the shared event codec responsible for validation and replay.
import { mergeBlobs as replay, writeBlob as encode } from '../client/project-blob.mjs';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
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

const sha1 = value => createHash('sha1').update(value).digest('hex');
const sanitize = value => value.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');
const outputKey = /^PLAYWRIGHT_BLOB_OUTPUT_(FILE|NAME|DIR)$/;

// The only merge arguments of the upstream fixture.
export function mergeArguments(args) {
  const params = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = {'--config':'config', '-c':'config', '--reporter':'reporter'}[args[i]];
    if (!name || typeof args[i + 1] !== 'string') throw Error('Unsupported merge arguments');
    params[name] = args[i + 1];
  }
  return params;
}

// Move the output variables out of a fixture environment. The HTML report is
// only written, so a request not to open it needs no action.
export function takeBlobEnv(env) {
  const taken = {};
  if (env.PLAYWRIGHT_HTML_OPEN === 'never') delete env.PLAYWRIGHT_HTML_OPEN;
  for (const key of Object.keys(env)) {
    if (!outputKey.test(key)) continue;
    taken[key.match(outputKey)[1]] = env[key];
    delete env[key];
  }
  return taken;
}

// Playwright's default archive name: report[-<projects>][-<command hash>][-<shard>].zip
function reportName({params = {}, tags, shard, readInput}) {
  const parts = params.project ? [params.project].flat() : [];
  const command = {};
  if (params.locations?.length) command.locations = params.locations;
  if (params.grep) command.grep = params.grep;
  if (params['grep-invert']) command.grepInvert = params['grep-invert'];
  if (params['only-changed']) command.onlyChanged = params['only-changed'];
  if (tags?.length) command.tags = [tags].flat().join(' ');
  if (params['test-list']) command.testList = sha1(readInput(params['test-list']));
  if (params['test-list-invert']) command.testListInvert = sha1(readInput(params['test-list-invert']));
  if (Object.keys(command).length) parts.push(sha1(JSON.stringify(command)).slice(0, 7));
  let name = 'report';
  if (parts.length) name += '-' + sanitize(parts.join('-'));
  if (shard) name += '-' + String(shard.current).padStart(String(shard.total).length, '0');
  return name + '.zip';
}

// "run" describes the command which produced a report: its parameters, tags,
// shard, output variables, configured reporters and working directory.
export async function writeBlob(file, report, local, run) {
  // The default output follows the nearest package within the fixture.
  const root = report.config.rootDir;
  const fallback = run && basename(file) === 'report.zip';
  const chosen = Array.isArray(run?.reporter) && run.reporter.some(([name, options]) => name === 'blob' && options?.outputDir);
  if (file === join(root, 'blob-report', 'report.zip') && local && !chosen) {
    const boundary = local('.');
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir)) {
      if (existsSync(local(join(dir, 'package.json')))) {
        file = local(join(dir, 'blob-report', 'report.zip'));
        break;
      }
      if (dir === boundary) break;
    }
  }
  if (run) {
    // Shards arrive as "1/3" from the command line.
    if (typeof run.shard === 'string') {
      const [current, total] = run.shard.split('/').map(Number);
      run = {...run, shard:{current, total}};
    }
    const output = run.env ?? {};
    const inside = path => local ? local(path) : path;
    if (output.FILE) file = inside(resolve(run.cwd ?? root, output.FILE));
    else {
      const folder = output.DIR ? inside(resolve(run.cwd ?? root, output.DIR)) : dirname(file);
      const name = output.NAME ?? (fallback ? reportName({...run,
        readInput:path => readFileSync(inside(resolve(run.cwd ?? root, path)))}) : basename(file));
      file = inside(resolve(folder, name));
      // Like Playwright, start from an empty output folder. Never clear a
      // folder which holds the project itself.
      const project = local ? local('.') : root;
      if (run.clean && fallback && folder !== project && folder !== root && !(root + sep).startsWith(folder + sep))
        await rm(folder, {recursive:true, force:true});
    }
  }
  await mkdir(dirname(file), {recursive:true});
  const dir = await mkdtemp(join(dirname(file), '.blob-'));
  try {
    const target = join(dir, 'report.zip');
    const source = join(dir, 'source.zip');
    await encode(source, report, local, run);
    await rewrite(source, target, events => {
      events[0].params.userAgent = require('playwright-core/lib/coreBundle').getUserAgent();
      if (events[1]?.method === 'onConfigure' && !events[1].params.config.version)
        events[1].params.config.version = require('playwright-core/package.json').version;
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

export async function mergeBlobs(files, outputDir, options) {
  // With an output folder, the caller prints a report. Problems with the
  // input belong in it.
  const failed = message => ({mergeError:true, config:{rootDir:outputDir, workers:0, projects:[]}, suites:[],
    errors:[{message}], stdout:[], stderr:[],
    stats:{expected:0, unexpected:0, skipped:0, flaky:0, duration:0, startTime:new Date().toISOString()}});
  if (!files.length && outputDir) return failed('No report files found in ' + outputDir);
  try {
    return await replay(files, outputDir, options);
  } catch (error) {
    if (outputDir && /newer version of Playwright|different test directories/.test(error.message))
      return failed(error.message);
    if (files.length !== 1 || error.message !== 'Incomplete or unsupported blob report') throw error;
    const dir = await mkdtemp(join(tmpdir(), 'blood-legacy-'));
    try {
      const target = join(dir, 'report.zip');
      if (!await rewrite(files[0], target, upgrade)) throw error;
      return await replay([target], outputDir, options);
    } finally { await rm(dir, {recursive:true, force:true}); }
  }
}
