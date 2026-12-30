// One test-mcp run: load a trusted Playwright config, run global setup and web
// servers, then schedule each project on the native Blood runner. A fresh
// process per run keeps config modules and environment changes isolated.
// Like a test run, this executes the project's JavaScript. It is not a sandbox.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { loadProjectModule, projectResolver } from '../client/project-resolver.mjs';
import { projectPlan, selectProjects, workers } from '../client/project-plan.mjs';
import { projectFiles } from '../client/project-files.mjs';
import { interruptRunner, startServer } from '../client/project-server.mjs';
import { collectResults } from '../client/project-results.mjs';
import { commonNames } from './reference-test-mcp-cjs.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hook = new URL('./reference-test-mcp-hook.mjs', import.meta.url).href;
const BROWSER_LOG = /^\[(?:\d+:\d+:)?\d{4}\/\d{6}\.\d+:(?:ERROR|WARNING|INFO):[^\n]*\n?/gm;
const SEED = `import { test, expect } from '@playwright/test';

test.describe('Test group', () => {
  test('seed', async ({ page }) => {
    // generate code here.
  });
});
`;

// Hook, web server and reporter output, in one order.
const output = [];
const emit = (text, stream = 'stdout') => {
  const line = stripVTControlCharacters(text).replace(/\n$/, '');
  if (line) output.push((stream === 'stderr' ? '[err] ' : '') + line);
};
for (const stream of ['stdout', 'stderr']) {
  process[stream].write = (chunk, encoding, callback) => {
    emit(String(chunk), stream);
    const done = typeof encoding === 'function' ? encoding : callback;
    if (done) queueMicrotask(done);
    return true;
  };
}

const controller = new AbortController();
let paused, activeRunner, stopping = false;
const calls = new Map();

const send = message => new Promise(done => process.connected ? process.send(message, done) : done());

function release() {
  stopping = true;
  if (paused) {
    paused.write(JSON.stringify({type:'resume'}) + '\n');
    paused = undefined;
  }
}

function abort() {
  release();
  controller.abort(Error('Test run interrupted'));
  if (activeRunner) interruptRunner(activeRunner);
}

const exists = path => statSync(path, {throwIfNoEntry:false});

async function loadConfig(request) {
  const cwd = realpathSync(request.cwd);
  const requested = resolve(cwd, request.configPath ?? '.');
  if (!exists(requested)) throw Error(requested + ' does not exist');
  const selected = realpathSync(requested);
  const configFile = exists(selected).isDirectory() ?
    ['ts','js','mts','mjs','cts','cjs'].map(ext => join(selected, 'playwright.config.' + ext)).find(path => exists(path)?.isFile()) :
    selected;
  const dir = configFile ? dirname(configFile) : selected;
  const resolveModule = projectResolver(undefined);
  commonNames();
  registerHooks({
    load:loadProjectModule,
    resolve(name, context, next) {
      if (name === '@playwright/test' || name === 'playwright/test')
        return {url:new URL('../client/test.js', import.meta.url).href, shortCircuit:true};
      if (name === 'playwright' || name === 'playwright-core')
        return {url:new URL('../client/index.js', import.meta.url).href, shortCircuit:true};
      return resolveModule(name, context, next);
    },
  });
  process.chdir(cwd);
  let config = {};
  if (configFile) {
    // Node's import-to-CommonJS bridge bypasses the project's require hooks.
    try {
      config = /\.m[jt]s$/.test(configFile) ? await import(pathToFileURL(configFile).href) : createRequire(import.meta.url)(configFile);
    } catch (error) {
      if (error.code !== 'ERR_REQUIRE_ASYNC_MODULE') throw error;
      config = await import(pathToFileURL(configFile).href);
    }
    config = config?.default ?? config;
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a Playwright config object');
  }
  const planned = projectPlan(config, dir, {});
  return {config, configFile, dir, cwd, rootPath:realpathSync(request.root ?? cwd), ...planned,
    runtime:mkdtempSync(join(tmpdir(), 'blood-test-mcp-'))};
}

// Exact paths win. Otherwise Playwright treats a location as a regexp.
function fileFilter(cwd, arg) {
  const match = /^(.*?):(\d+)(?::(\d+))?$/.exec(arg);
  const target = match ? match[1] : arg;
  const path = resolve(cwd, target);
  const canonical = exists(path) && realpathSync(path);
  const pattern = canonical ? undefined : new RegExp(target, 'i');
  return {
    accepts:file => canonical ? file === canonical || file.startsWith(canonical + sep) : pattern.test(file),
    line:Number(match?.[2] ?? 0), column:Number(match?.[3] ?? 0),
  };
}

function filesFor(entry) {
  const {project, options} = entry;
  return projectFiles({...options, testDir:project.testDir,
    respectGitIgnore:options.respectGitIgnore ?? options.testDir === undefined});
}

// `selection` is {files, locations}. Without one the whole project runs.
function manifest(loaded, entry, selection, overrides) {
  const {config, configFile, dir, cwd, projects} = loaded;
  const {project} = entry;
  const files = selection?.files ?? filesFor(entry);
  if (!files.length) return;
  entry.resultsDir ??= mkdtempSync(join(loaded.runtime, 'project-'));
  const path = join(entry.resultsDir, 'project.json');
  const {webServer, ...details} = project;
  const source = configFile ?? join(dir, 'playwright.config.js');
  const full = {configFile:source, rootDir:resolve(dir, config.testDir ?? '.'), workers:workers(config.workers),
    globalTimeout:0, maxFailures:0, updateSnapshots:config.updateSnapshots ?? 'default', metadata:config.metadata ?? {},
    projects:projects.map(({webServer:_, ...p}) => p)};
  writeFileSync(path, JSON.stringify({
    ...details, ...overrides, cwd, testMcp:true, locations:selection?.locations ?? {}, liveFile:join(loaded.runtime, 'live.jsonl'),
    liveQuiet:!!config.quiet, resultsDir:entry.resultsDir, exportEnv:entry.exportEnv, config:full,
    configFile:source, configSource:configFile, rootDir:full.rootDir,
    use:{baseURL:process.env.PLAYWRIGHT_TEST_BASE_URL, ...project.use, ...overrides?.use},
    tsconfig:config.tsconfig && resolve(dir, config.tsconfig),
    filters:{include:[], exclude:[], cli:[], invert:[]},
  }, (_, value) => {
    if (typeof value === 'function' || value instanceof RegExp) throw Error('Project fixture values must be JSON data');
    return value;
  }));
  return {path, files};
}

async function runner(loaded, entry, job, {list, pause, debug}) {
  controller.signal.throwIfAborted();
  const {project} = entry;
  const count = debug || pause ? 1 : workers(loaded.config.workers);
  const argv = ['--json', '--pass-with-no-tests', '--reuse-browser', '--file-workers',
    '--browser=' + (project.use.browserName ?? project.use.defaultBrowserType ?? 'chromium'),
    '--workers=' + count, '--retries=' + (debug ? 0 : project.retries), '--timeout=' + (debug ? 0 : project.timeout),
    '--repeat-each=' + project.repeatEach, '--last-failed-file=' + join(entry.resultsDir, 'last-run.json'),
    ...(list ? ['--list'] : []), ...job.files];
  const env = {...process.env, ...entry.env, BLOOD_TEST_PROJECT:job.path,
    BLOOD_DRIVER:process.env.BLOOD_DRIVER || join(root, 'form-test')};
  delete env.BLOOD_TEST_MCP_SOCKET;
  delete env.BLOOD_TEST_MCP_PAUSE;
  if (!list) {
    env.NODE_OPTIONS = '--import=' + hook;
    env.BLOOD_TEST_MCP_SOCKET = loaded.socket;
    if (pause) env.BLOOD_TEST_MCP_PAUSE = pause;
  }
  const child = spawn(process.env.BLOOD_RUNNER || join(root, 'runner/runner'), argv,
    {cwd:root, env, detached:true, stdio:['ignore','pipe','pipe']});
  activeRunner = child;
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-65536); });
  const status = await new Promise((ok, fail) => child.once('error', fail).once('close', ok));
  activeRunner = undefined;
  controller.signal.throwIfAborted();
  let report;
  try { report = JSON.parse(stdout); }
  catch { throw Error(stripVTControlCharacters(stderr).trim() || 'Runner did not produce a report'); }
  return {...report, status, stderr:stripVTControlCharacters(stderr)};
}

// Discovery for one project, with stable ids and source locations.
async function list(loaded, entry, selection) {
  const job = manifest(loaded, entry, selection);
  if (!job) return [];
  const report = await runner(loaded, entry, job, {list:true});
  if (report.status) throw Error((report.errors?.map(e => e.message).join('\n') || report.stderr.trim() || 'Test discovery failed'));
  collectResults(entry.resultsDir, report.specs, entry);
  return report.specs.map(spec => ({...spec, projectName:entry.project.name,
    file:relative(entry.project.testDir, spec.path).replaceAll('\\', '/')}));
}

const label = spec => (spec.projectName ? '[project=' + spec.projectName + '] › ' : '') +
  spec.file + ':' + spec.location?.line + ':' + spec.location?.column + ' › ' + spec.title;

async function listAll(loaded) {
  const lines = [], files = new Set();
  const entries = [...loaded.plan].sort((a, b) => loaded.projects.indexOf(a.project) - loaded.projects.indexOf(b.project));
  for (const entry of entries) {
    for (const spec of await list(loaded, entry)) {
      lines.push(`  [id=${spec.id}] ${label(spec)}`);
      files.add(spec.path);
    }
  }
  const plural = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
  return ['Listing tests:', ...lines, `Total: ${plural(lines.length, 'test')} in ${plural(files.size, 'file')}`].join('\n');
}

async function globalSetup(loaded, resources) {
  const {config, dir, configFile, plan} = loaded;
  const require = createRequire(configFile ?? join(dir, 'x.js'));
  async function hookFunction(name) {
    const local = resolve(dir, name);
    const path = exists(local)?.isFile() ? local : require.resolve(name);
    const fn = /\.c[jt]s$/.test(path) ? require(path) : (await import(pathToFileURL(path).href)).default;
    if (typeof fn !== 'function') throw Error('Expected a default function in ' + name);
    return fn({...config, configFile, rootDir:resolve(dir, config.testDir ?? '.'), projects:loaded.projects});
  }
  const servers = [config.webServer ?? [], ...plan.map(entry => entry.project.webServer)].flat();
  if (config.webServer?.port) process.env.PLAYWRIGHT_TEST_BASE_URL = 'http://localhost:' + config.webServer.port;
  for (const server of servers) await webServer(server, dir, resources);
  for (const name of [config.globalTeardown ?? []].flat().reverse()) resources.defer(() => hookFunction(name));
  for (const name of [config.globalSetup ?? []].flat()) {
    controller.signal.throwIfAborted();
    const cleanup = await hookFunction(name);
    if (typeof cleanup === 'function') resources.defer(cleanup);
  }
}

// The shared server lifecycle merges both pipes into stderr. Keep them apart
// by letting it manage readiness while its command writes through our relay.
async function webServer(server, dir, resources) {
  const name = server.name ?? 'WebServer';
  const relayDir = mkdtempSync(join(tmpdir(), 'blood-web-'));
  const logs = {stdout:join(relayDir, 'out'), stderr:join(relayDir, 'err')};
  const offsets = {stdout:0, stderr:0};
  const piped = {stdout:server.stdout === 'pipe', stderr:(server.stderr ?? 'pipe') === 'pipe'};
  const drain = () => {
    for (const stream of ['stdout', 'stderr']) {
      if (!piped[stream] || !exists(logs[stream])) continue;
      const text = readFileSync(logs[stream], 'utf8').slice(offsets[stream]);
      offsets[stream] += text.length;
      for (const line of text.split('\n')) if (line) emit('[' + name + '] ' + line, stream);
    }
  };
  resources.defer(() => { drain(); rmSync(relayDir, {recursive:true, force:true}); });
  await startServer({
    ...server,
    command:'( ' + server.command + '\n) > "$BLOOD_WEB_OUT" 2> "$BLOOD_WEB_ERR"',
    env:{...server.env, BLOOD_WEB_OUT:logs.stdout, BLOOD_WEB_ERR:logs.stderr},
    stdout:'ignore', stderr:'ignore', wait:undefined,
  }, dir, resources, controller.signal);
  if (server.wait) {
    const deadline = performance.now() + (server.timeout || 60000);
    for (;;) {
      const ready = ['stdout', 'stderr'].some(stream => {
        const pattern = server.wait[stream];
        if (!pattern || !exists(logs[stream])) return false;
        pattern.lastIndex = 0;
        return pattern.test(stripVTControlCharacters(readFileSync(logs[stream], 'utf8')));
      });
      if (ready) break;
      if (performance.now() > deadline) throw Error('Timed out waiting for webServer ' + name);
      await new Promise(done => setTimeout(done, 20));
      controller.signal.throwIfAborted();
    }
  }
  drain();
}

function formatDuration(ms) {
  return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's';
}

// Follows the worker journal: test output and finished attempts, in order.
function reporter(loaded) {
  const path = join(loaded.runtime, 'live.jsonl');
  writeFileSync(path, '');
  const decoder = new StringDecoder('utf8');
  let offset = 0, rest = '', index = 0;
  const tests = new Map();
  const started = performance.now();
  function drain() {
    const fd = openSync(path, 'r');
    try {
      const data = Buffer.alloc(fstatSync(fd).size - offset);
      offset += readSync(fd, data, 0, data.length, offset);
      rest += decoder.write(data);
    } finally { closeSync(fd); }
    const lines = rest.split('\n');
    rest = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.stream) {
        // The driver forwards Chromium's own log lines. They are not test output.
        const raw = event.text ?? Buffer.from(event.buffer, 'base64').toString();
        const text = event.stream === 'stderr' ? raw.replace(BROWSER_LOG, '') : raw;
        if (text) emit(text, event.stream);
        continue;
      }
      if (!event.finished) continue;
      const [project, , title, retry] = JSON.parse(event.key);
      const name = `[id=${event.testId}] ` + title.replace(/^\[(.*?)\] › /, '[project=$1] › ');
      const test = tests.get(event.testId) ?? {project, name, attempts:[], index:++index};
      tests.set(event.testId, test);
      test.attempts.push(event);
      const mark = event.status === 'skipped' ? '-' : event.status === event.expectedStatus ? '✓' : '✘';
      output.push(`  ${mark}  ${test.index} ${name}` + (retry ? ` (retry #${retry})` : '') +
        (event.status === 'skipped' ? '' : ` (${formatDuration(event.duration)})`));
    }
  }
  function summary(lost) {
    drain();
    const groups = {failed:[], flaky:[], skipped:[], passed:[]};
    for (const test of tests.values()) {
      const last = test.attempts.at(-1);
      const key = last.status === 'skipped' ? 'skipped' : last.status !== last.expectedStatus ? 'failed' :
        test.attempts.length > 1 ? 'flaky' : 'passed';
      groups[key].push(test);
    }
    groups.failed.forEach((test, i) => {
      const errors = test.attempts.at(-1).details ?? [];
      output.push('', `  ${i + 1}) ${test.name} ` + '─'.repeat(20), '',
        ...errors.map(error => stripVTControlCharacters([error.stack ?? error.message, error.snippet].filter(Boolean).join('\n\n'))
          .split('\n').map(line => line ? '    ' + line : '').join('\n')), '');
    });
    // A killed or crashed worker leaves no journal entry. Never hide it.
    for (const spec of lost) output.push(`  ${spec.title}: ${spec.error ?? 'worker did not report a result'}`);
    if (groups.failed.length + lost.length) output.push(`  ${groups.failed.length + lost.length} failed`,
      ...groups.failed.map(test => '    ' + test.name), ...lost.map(spec => '    ' + spec.title));
    for (const key of ['flaky', 'skipped'])
      if (groups[key].length) output.push(`  ${groups[key].length} ${key}`);
    output.push(`  ${groups.passed.length} passed (${formatDuration(performance.now() - started)})`);
  }
  return {drain, summary};
}

async function channel(loaded, onPaused) {
  loaded.socket = join(loaded.runtime, 'worker.sock');
  const server = createServer(socket => {
    socket.on('error', () => {});
    createInterface({input:socket, crlfDelay:Infinity}).on('line', line => {
      const message = JSON.parse(line);
      if (message.type === 'paused') {
        paused = socket;
        onPaused(message.message);
        if (stopping) release();
      } else if (message.type === 'result') {
        calls.get(message.id)?.(message.result);
        calls.delete(message.id);
      }
    });
    socket.on('close', () => {
      if (paused === socket) paused = undefined;
      for (const done of calls.values()) done({error:'The paused test has ended'});
      calls.clear();
    });
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(loaded.socket, ok));
  return server;
}

// Runs the selected projects. `roots` maps a root project to its selection.
async function execute(loaded, select, {pause, debug} = {}) {
  const {plan} = loaded;
  for (const entry of plan) for (const dep of [...entry.deps, ...entry.owners]) dep.exportEnv = true;
  let reported = false;
  const report = state => {
    if (reported) return;
    reported = true;
    void send({type:'result', status:state, output:output.join('\n')});
  };
  let status = 'passed';
  const lost = [];
  let server, watcher, live;
  try {
    {
      await using resources = new AsyncDisposableStack();
      await globalSetup(loaded, resources);
      const selections = new Map();
      for (const entry of plan) entry.selected = false;
      for (const entry of plan) {
        const selection = await select(entry);
        if (!selection) continue;
        entry.selected = true;
        selections.set(entry, selection);
      }
      const selected = await selectProjects(plan, async entry => entry.selected);
      const chosen = selected.filter(entry => entry.selected || entry.dependency);
      let total = 0, parallel = 1;
      const jobs = [];
      for (const entry of chosen) {
        const selection = entry.dependency ? undefined : selections.get(entry);
        const specs = await list(loaded, entry, selection);
        total += specs.length;
        parallel = Math.max(parallel, Math.min(workers(loaded.config.workers), new Set(specs.map(s => s.path)).size));
        if (specs.length) jobs.push({entry, selection});
      }
      if (!total) {
        output.push('Error: No tests found');
        status = 'failed';
      } else {
        live = reporter(loaded);
        output.push(`\nRunning ${total} test${total === 1 ? '' : 's'} using ${parallel} worker${parallel === 1 ? '' : 's'}`);
        server = await channel(loaded, message => {
          live.drain();
          output.push(message);
          report('paused');
        });
        watcher = setInterval(live.drain, 25);
        for (const {entry, selection} of jobs) {
          entry.env = Object.assign({}, ...[...entry.deps, ...entry.owners].map(dep => dep.env));
          if (entry.deps.some(dep => dep.failed)) { entry.failed = true; continue; }
          const target = !entry.dependency;
          const job = manifest(loaded, entry, selection, debug && target ?
            {timeout:0, retries:0, use:{actionTimeout:5000}} : pause && target ? {timeout:0, retries:0} : undefined);
          const result = await runner(loaded, entry, job,
            {pause:target ? pause : undefined, debug:target && debug});
          live.drain();
          collectResults(entry.resultsDir, result.specs, entry);
          entry.failed = result.status !== 0;
          if (entry.failed) status = 'failed';
          for (const spec of result.specs)
            if (spec.outcome !== 'expected' && !spec.attempts.at(-1)?.startTime) lost.push({title:spec.title, error:spec.attempts.at(-1)?.error});
          if (result.status && !result.specs.length) output.push(result.stderr.trim());
        }
        clearInterval(watcher);
        live.summary(lost);
      }
    }
  } catch (error) {
    live?.drain();
    status = controller.signal.aborted ? 'interrupted' : 'failed';
    let inner = error;
    while (inner instanceof SuppressedError) inner = inner.suppressed;
    output.push(inner?.message?.startsWith('Error') ? inner.message : String(inner));
  } finally {
    clearInterval(watcher);
    server?.close();
  }
  report(status);
}

// Seed selection matches the pinned planner: the first project that no other
// project depends on, unless one is named.
function seedEntry(loaded, name) {
  const {plan, projects} = loaded;
  const used = new Set(plan.flatMap(entry => [...entry.deps, entry.teardown].filter(Boolean)));
  const entry = name ? plan.find(item => item.project.name === name) :
    [...plan].sort((a, b) => projects.indexOf(a.project) - projects.indexOf(b.project)).find(item => !used.has(item));
  if (!entry) throw Error(name ? `Project ${name} not found` : 'No top-level project');
  return entry;
}

function seedFile(loaded, entry, requested) {
  const {testDir} = entry.project;
  if (requested) {
    for (const base of [testDir, loaded.dir, loaded.rootPath]) {
      const path = resolve(base, requested);
      if (exists(path)?.isFile()) return realpathSync(path);
    }
    throw Error('seed test not found.');
  }
  const found = filesFor(entry).find(file => basename(file).includes('seed'));
  if (found) return found;
  mkdirSync(testDir, {recursive:true});
  const path = join(testDir, 'seed.spec.ts');
  writeFileSync(path, SEED, {flag:'wx'});
  return path;
}

async function start(request) {
  let loaded;
  try {
    loaded = await loadConfig(request);
    await send({type:'config', testDirs:loaded.projects.map(project => project.testDir), rootPath:loaded.rootPath,
      testIdAttribute:loaded.config.use?.testIdAttribute});
    if (request.mode === 'config') return await send({type:'result', status:'passed', output:''});
    if (request.mode === 'list') {
      const text = await listAll(loaded);
      return await send({type:'result', status:'passed', output:[...output, text].join('\n')});
    }
    if (request.mode === 'run') {
      const names = request.projects?.length ? request.projects : undefined;
      for (const name of names ?? [])
        if (!loaded.projects.some(project => project.name === name)) throw Error(`Project ${name} not found`);
      const paths = (request.locations ?? []).map(arg => fileFilter(loaded.cwd, arg));
      return await execute(loaded, entry => {
        if (names && !names.includes(entry.project.name)) return;
        if (!names && entry.options.default === false) return;
        const locations = {};
        const files = filesFor(entry).filter(file => {
          const matches = paths.filter(filter => filter.accepts(file));
          if (matches.length && matches.every(filter => filter.line))
            locations[file] = matches.map(({line, column}) => ({line, column}));
          return !paths.length || matches.length;
        });
        return files.length ? {files, locations} : undefined;
      });
    }
    if (request.mode === 'debug') {
      let found;
      for (const entry of loaded.plan) {
        const spec = (await list(loaded, entry)).find(item => item.id === request.testId);
        if (spec) { found = {entry, spec}; break; }
      }
      if (!found) throw Error('Test not found: ' + request.testId);
      const {entry, spec} = found;
      return await execute(loaded, item => item === entry ?
        {files:[spec.path], locations:{[spec.path]:[spec.location]}} : undefined, {pause:'error', debug:true});
    }
    if (request.mode === 'seed') {
      const target = seedEntry(loaded, request.project);
      const file = seedFile(loaded, target, request.seedFile);
      await send({type:'seed', file, content:readFileSync(file, 'utf8')});
      return await execute(loaded, item => item === target ? {files:[file], locations:{}} : undefined, {pause:'end'});
    }
    throw Error('Unknown run mode');
  } catch (error) {
    await send({type:'error', message:String(error?.message?.startsWith('Error') ? error.message : error)});
  } finally {
    if (loaded) rmSync(loaded.runtime, {recursive:true, force:true});
  }
}

let running;
process.on('message', message => {
  if (message.type === 'start') running ??= start(message).finally(async () => {
    await send({type:'done'});
    // Setup hooks may leave timers behind. The run and its teardown are over.
    process.exit(0);
  });
  else if (message.type === 'stop') release();
  else if (message.type === 'abort') abort();
  else if (message.type === 'browser') {
    if (!paused) return void send({type:'browser-result', id:message.id, result:{error:'Must setup test before interacting with the page'}});
    calls.set(message.id, result => void send({type:'browser-result', id:message.id, result}));
    paused.write(JSON.stringify({type:'call', id:message.id, name:message.name, args:message.args}) + '\n');
  }
});
process.on('disconnect', () => {
  release();
  // Never outlive the server if a hook or worker does not settle.
  setTimeout(() => { if (activeRunner) interruptRunner(activeRunner); process.exit(1); }, 5000).unref();
  if (!running) process.exit(0);
});
