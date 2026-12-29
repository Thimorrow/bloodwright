// Adapt trusted Playwright configs to the native scheduler, one invocation per project.
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { spawnSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProjectModule, projectResolver } from './project-resolver.mjs';
import { closure, projectPlan, selectProjects, updateModes, workers } from './project-plan.mjs';
import { interruptRunner, startServer } from './project-server.mjs';
import { plainError, reporterEntries, reporters } from './project-report.mjs';
import { collectResults, discoveredSpecs, focusedItems } from './project-results.mjs';
import { PLAYWRIGHT_VERSION } from './version.js';
import { fileHash } from './test-artifacts.js';
import { projectFiles } from './project-files.mjs';
import { changedFiles, listedFile, parseLocation, testList, toRegExp } from './project-select.mjs';

const [caller, ...argv] = process.argv.slice(2);
// parseArgs cannot express that the value of an option is optional.
const args = [], optional = {'--only-changed':() => 'HEAD', '--shuffle':() => String(Math.floor(Math.random() * 1e9))};
for (let i = 0; i < argv.length; ++i) {
  const update = argv[i] === '-u' || argv[i] === '--update-snapshots';
  if (Object.hasOwn(optional, argv[i])) args.push(argv[i] + '=' + (/^[^-]/.test(argv[i + 1] ?? '') ? argv[++i] : optional[argv[i]]()));
  else if (update) args.push('--update-snapshots=' + (updateModes.includes(argv[i + 1]) ? argv[++i] : 'changed'));
  else args.push(argv[i]);
}
const cwd = realpathSync(caller);
const root = resolve(import.meta.dirname, '..');
const runner = process.env.BLOOD_RUNNER || resolve(root, 'runner/runner');
const exists = path => statSync(path, { throwIfNoEntry: false });
const configAt = dir => ['ts','js','mts','mjs','cts','cjs'].map(ext => join(dir, 'playwright.config.' + ext))
  .find(path => exists(path)?.isFile());

const snapshotOptions = {'update-snapshots':{type:'string'}, 'ignore-snapshots':{type:'boolean'}};

function updateMode(value) {
  if (!updateModes.includes(value)) throw Error('Invalid snapshot update mode: ' + value + '. Expected ' + updateModes.join(', '));
  return value;
}

// Without a config the runner hands its environment to the test hosts.
function run(argv, env = process.env) {
  const {tokens, values} = parseArgs({args:argv, options:snapshotOptions, allowPositionals:true, strict:false, tokens:true});
  const used = new Set(tokens.filter(token => Object.hasOwn(snapshotOptions, token.name ?? '')).map(token => token.index));
  argv = argv.filter((_, i) => !used.has(i));
  env = {...env};
  // The pinned upstream checkout must stay unchanged.
  if (env.BLOOD_UPSTREAM_REFERENCE !== '1')
    env.BLOOD_UPDATE_SNAPSHOTS = updateMode(values['update-snapshots'] ?? env.BLOOD_UPDATE_SNAPSHOTS ?? 'default');
  if (values['ignore-snapshots']) env.BLOOD_IGNORE_SNAPSHOTS = '1';
  argv = withDefaults(argv);
  const result = spawnSync(runner, argv, { env, stdio:'inherit' });
  if (result.error) throw result.error;
  if (result.signal) throw Error('Runner terminated by ' + result.signal);
  return result;
}

const reporterDefaults = {preserveOutput:'always', reportSlowTests:{max:5, threshold:300000}, updateSourceMethod:'patch',
  grep:/.*/, grepInvert:null, globalSetup:null, globalTeardown:null};

function shardOf(value) {
  const [, current, total] = /^(\d+)\/(\d+)$/.exec(value ?? '') ?? [];
  return total ? {current:Number(current), total:Number(total)} : undefined;
}

// The native runner is serial and isolated by default. Share browsers and use
// several workers here, as in a configured project.
function withDefaults(argv) {
  const {tokens} = parseArgs({args:argv, allowPositionals:true, strict:false, tokens:true});
  const has = name => tokens.some(token => token.kind === 'option' && token.name === name);
  const isolated = has('isolate-tests');
  if (isolated && has('reuse-browser')) throw Error('Conflicting worker options');
  return [
    ...(isolated || has('reuse-browser') ? [] : ['--reuse-browser']),
    ...(has('workers') || has('j') ? [] : ['--workers=' + workers()]),
    ...argv.filter(arg => arg !== '--isolate-tests'),
  ];
}

// Every run starts with empty artifact folders. The record for --last-failed stays.
function clearOutput({outputDir, testDir}, dir) {
  if ([cwd, dir, testDir].some(path => (path + sep).startsWith(outputDir + sep))) return;
  if (!exists(outputDir)?.isDirectory()) return;
  for (const name of readdirSync(outputDir))
    if (!name.startsWith('.blood-last-run.json')) rmSync(join(outputDir, name), {recursive:true, force:true});
}

// Keep the event loop free to drain server pipes and handle interruptions.
async function execute(argv, manifest, signal, quiet = false, inherited = {}) {
  signal.throwIfAborted();
  const env = {...process.env, BLOOD_TEST_PROJECT:manifest};
  for (const [key, value] of Object.entries(inherited)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  const child = spawn(runner, ['--json', '--pass-with-no-tests', ...argv], {
    cwd:root, detached:true, stdio:['inherit','pipe',quiet ? 'pipe' : 'inherit'],
    env,
  });
  const interrupt = () => interruptRunner(child);
  signal.addEventListener('abort', interrupt, {once:true});
  try {
    let output = '', diagnosis = '';
    child.stderr?.setEncoding('utf8').on('data', data => { diagnosis = (diagnosis + data).slice(-65536); });
    child.stdout.setEncoding('utf8').on('data', data => { output += data; });
    const status = await new Promise((ok, fail) => child.once('error', fail).once('close', ok));
    signal.throwIfAborted();
    if (status === null || !output) throw Error(['Runner did not produce a report', diagnosis.trim()].filter(Boolean).join('\n'));
    return { status, ...JSON.parse(output) };
  } finally { signal.removeEventListener('abort', interrupt); }
}

async function main() {
  const options = {
    config: { type: 'string', short: 'c' }, tsconfig: { type: 'string' },
    'add-reporter':{type:'string',multiple:true}, 'no-deps': {type:'boolean'}, grep:{type:'string',short:'g'}, reporter:{type:'string'},
    project: { type: 'string', multiple: true }, browser: { type: 'string' }, ...snapshotOptions,
    workers: { type: 'string', short: 'j' }, 'grep-invert': { type: 'string', short: 'G' }, 'fail-fast': { type: 'boolean', short: 'x' },
    ...Object.fromEntries(['last-failed-file','trace','output','global-timeout','filter','timeout','retries','repeat-each','max-failures','shard','test-list','test-list-invert','only-changed','shuffle']
      .map(key => [key, {type:'string'}])),
    ...Object.fromEntries(['last-failed','fully-parallel','isolate-tests','quiet','list','json','reuse-browser','forbid-only','pass-with-no-tests','fail-on-flaky-tests','headed']
      .map(key => [key, {type:'boolean'}])),
  };
  // Only positional directories can trigger config execution. A filter
  // or another flag value can coincidentally name a project on disk.
  const parsed = parseArgs({args, options, allowPositionals:true, strict:false});
  const directory = parsed.positionals.find(arg => exists(resolve(cwd, arg))?.isDirectory() && configAt(resolve(cwd, arg)));
  if (args.includes('--help')) {
    const {status} = run(args);
    console.log(`
Playwright projects
  -c, --config PATH        Config file or project directory
  --tsconfig PATH          Resolve TypeScript imports with this config
  --project NAME           Configured project name or wildcard
  --no-deps                Omit automatic dependencies and teardown projects
  -g, --grep PATTERN       Match titles, tags, project and file. /pattern/ respects case
  -G, --grep-invert PATTERN
                           Exclude matches
  --test-list FILE         Run the listed tests, one per line: [project] > file > group > test
  --test-list-invert FILE  Skip the listed tests
  --only-changed [REF]     Run test files affected by uncommitted changes, or by changes since REF
  --shuffle [SEED]         Run files, and parallel tests within them, in a random order
  --headed                 Show the browser windows
  --reporter NAMES         Comma-separated built-ins or a custom reporter path
  --add-reporter NAME      Append a reporter to the configured set
  --output DIR             Base directory for test artifacts
  --trace MODE             Override use.trace
  -u, --update-snapshots [MODE]
                           Write baselines: changed (default), all, missing or none
  --ignore-snapshots       Skip snapshot comparisons
  --global-timeout MS      Limit the run including server startup
  --fully-parallel         Allow multiple workers within a file
  --isolate-tests          Start a separate process for each attempt`);
    return status;
  }
  const configured = parsed.values.config || parsed.values.tsconfig || directory || configAt(cwd);
  if (!configured && nativeOnly(parsed)) return run(args).status;
  const { values, positionals } = parseArgs({args, options, allowPositionals:true});
  const requested = resolve(cwd, values.config ?? directory ?? '.');
  const selected = exists(requested) ? realpathSync(requested) : requested;
  // Without a config the folder itself is a project with default settings.
  const configFile = !configured ? undefined : exists(selected)?.isDirectory() ? configAt(selected) : selected;
  if (!configFile && values.config === undefined && values.tsconfig) {
    const forwarded = args.slice();
    const index = forwarded.findIndex(arg => arg === '--tsconfig' || arg.startsWith('--tsconfig='));
    forwarded.splice(index, forwarded[index] === '--tsconfig' ? 2 : 1);
    return run(forwarded, { ...process.env, BLOOD_TEST_TSCONFIG:resolve(cwd, values.tsconfig) }).status;
  }
  if (configured && (!configFile || !exists(configFile)?.isFile())) throw Error('No Playwright config at ' + selected);
  const dir = configFile ? dirname(configFile) : cwd;
  const tsconfig = values.tsconfig && resolve(cwd, values.tsconfig);
  const resolveProject = projectResolver(tsconfig);
  const hooks = registerHooks({
    load: loadProjectModule,
    resolve(name, context, next) {
      if (name === '@playwright/test' || name === 'playwright/test')
        return {url: new URL('./test.js', import.meta.url).href, shortCircuit: true};
      if (name === 'playwright' || name === 'playwright-core')
        return {url:new URL('./index.js', import.meta.url).href, shortCircuit:true};
      return resolveProject(name, context, next);
    },
  });
  const log = console.log;
  const controller = new AbortController();
  const interrupt = () => controller.abort(Error('Test run interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    // Stdout carries the report of --json. A config may print whatever it wants.
    if (values.json) console.log = console.error;
    process.chdir(cwd);
    process.env.BLOOD_DRIVER ||= join(root, 'form-test');
    const config = configFile ? await load(configFile) : {};
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a Playwright config object');
    if (values['isolate-tests'] && values['reuse-browser']) throw Error('Conflicting worker options');
    if (values.browser && config.projects)
      throw Error('Cannot use --browser option when configuration file defines projects. Specify browserName in the projects instead.');
    const {plan, projects} = projectPlan(config, dir, values);
    for (const entry of plan) {
      for (const dep of [...entry.deps, ...entry.owners]) dep.exportEnv = true;
    }
    const globalTimeout = Number(values['global-timeout'] ?? config.globalTimeout ?? 0);
    const maxFailures = values['fail-fast'] ? 1 : Number(values['max-failures'] ?? config.maxFailures ?? 0);
    for (const limit of [globalTimeout, maxFailures])
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 2147483647) throw Error('Invalid timeout or failure limit');
    const full = {
      ...reporterDefaults, ...config, argv, version:PLAYWRIGHT_VERSION, tags:[config.tag ?? []].flat(),
      forbidOnly:values['forbid-only'] ?? config.forbidOnly ?? false, fullyParallel:values['fully-parallel'] ?? config.fullyParallel ?? false,
      failOnFlakyTests:values['fail-on-flaky-tests'] ?? config.failOnFlakyTests ?? false, quiet:values.quiet ?? config.quiet ?? false,
      shard:shardOf(values.shard) ?? config.shard ?? null, metadata:{...config.metadata, ...values.shuffle && {shuffleSeed:values.shuffle}},
      webServer:Array.isArray(config.webServer) ? null : config.webServer ?? null,
      updateSnapshots:updateMode(values['update-snapshots'] ?? config.updateSnapshots ?? 'default'),
      projects, globalTimeout, maxFailures, configFile, configDir:dir, rootDir:resolve(dir, config.testDir ?? '.'),
      workers:workers(values.workers ?? config.workers),
      filteredProjects:plan.filter(entry => entry.selected).map(entry => entry.project),
    };
    let setting = values.reporter || config.reporter;
    // Editors and wrappers append a reporter this way without touching the arguments.
    const extra = [...values['add-reporter'] ?? [], ...process.env.PW_TEST_REPORTER ? [process.env.PW_TEST_REPORTER] : []];
    if (extra.length) {
      setting = [...setting ? reporterEntries(setting) : values.json ? [] : [[process.env.CI ? 'dot' : 'list']], ...extra.map(name => [name])];
    }
    const output = await reporters(setting, full, values);
    const report = { specs:[] };
    if (!values.list) report.stats = {expected:0, unexpected:0, flaky:0};
    const runtime = mkdtempSync(join(tmpdir(), 'blood-project-'));
    const liveFile = output.live ? join(runtime, 'report-events.jsonl') : undefined;
    let status = 0;
    let custom = false, stopped = false, focused = false;
    let timedOut = false, phase = 'global setup';
    const timer = globalTimeout && !values.list ? setTimeout(() => {
      timedOut = true;
      controller.abort(Error('Timed out waiting ' + globalTimeout / 1000 + 's for the ' + phase + ' to run'));
    }, globalTimeout) : undefined;
    try {
      await using resources = new AsyncDisposableStack();
      if (!values.list) for (const {project} of plan) clearOutput(project, dir);
      if (!values.list) await setup(full, config.webServer, plan, resources, controller.signal,
        values.json ? (_, text) => process.stderr.write(text) : output.onOutput);
      phase = 'test suite';
      const lists = {include:values['test-list'] && testList(resolve(cwd, values['test-list'])),
        exclude:values['test-list-invert'] && testList(resolve(cwd, values['test-list-invert']))};
      const changed = values['only-changed'] && changedFiles(values['only-changed'], dir);
      const paths = positionals.map(fileFilter);
      let sharded = !output.preprocesses;
      const prepare = (entry, list) => invocation(entry, {list, sharded, lists, changed, steps:output.steps, liveFile, configFile, full, paths, tsconfig, runtime, values,
        remaining:maxFailures && !values.list && !entry.owners.length ? Math.max(0, maxFailures - report.stats.unexpected) : 0});
      let selected = await selectProjects(plan, async entry => {
        const job = prepare(entry, true);
        if (!job) return false;
        // File selection alone needs no additional spec import.
        if (!values['last-failed'] && !paths.some(p => p.line) && !values.grep && !values['grep-invert'] && !values.filter && !values.shard && !full.shard &&
            !lists.include && !lists.exclude && !changed &&
            !entry.options.grep && !entry.options.grepInvert) return true;
        entry.listed = await execute(job.argv, job.manifest, controller.signal, true);
        return entry.listed.status !== 0 || entry.listed.specs.length > 0;
      });
      // Reporters see every test before the first one runs. A single project
      // announces its tests on its own, which saves loading each file twice.
      const alone = output.live && !output.preprocesses && selected.length === 1 && !full.shard && !values['last-failed'] && !values.filter;
      if (!alone) {
        let catalog = [];
        for (const entry of selected) {
          const job = prepare(entry, true);
          if (!job) continue;
          // Dependencies run in full, whatever their first listing selected.
          if (!entry.listed || entry.dependency) entry.listed = await execute(job.argv, job.manifest, controller.signal, true);
          const specs = entry.listed.specs.map(spec => ({...spec, project:entry.project.name, projectId:entry.project.id}));
          collectResults(entry.resultsDir, specs, entry);
          catalog.push(...specs);
        }
        // A focused test leaves out every other file and project.
        const focused = new Map(selected.filter(entry => !entry.dependency)
          .map(entry => [entry, new Set(focusedItems(entry.resultsDir, prepare(entry, true)?.files ?? []).map(item => item.path))]).filter(([, files]) => files.size));
        if (focused.size && !full.forbidOnly) {
          for (const [entry, files] of focused) {
            entry.focused = true;
            entry.listed.specs = entry.listed.specs.filter(spec => files.has(spec.path));
          }
          selected = closure(selected, [...focused.keys()]);
          catalog = catalog.filter(spec => selected.some(entry => entry.project.id === spec.projectId && (entry.dependency || focused.get(entry).has(spec.path))));
        }
        const dependencies = new Set(selected.filter(entry => entry.dependency).map(entry => entry.project.id));
        if (!output.preprocesses) output.begin(catalog, dependencies);
        else {
          const {changes, customShards} = await output.preprocess(catalog, dependencies, left => {
            selected = closure(selected, selected.filter(entry => !entry.dependency && left.has(entry.project.id)));
            return new Set(selected.map(entry => entry.project.id));
          });
          custom = customShards;
          sharded = !customShards;
          for (const entry of selected) entry.planned = changes.get(entry.project.id);
        }
      }
      for (const entry of selected) {
        const {project, deps} = entry;
        entry.env = Object.assign(Object.create(null), ...[...deps, ...entry.owners].map(dep => dep.env));
        const limited = !values.list && maxFailures > 0 && report.stats.unexpected >= maxFailures && !entry.owners.length;
        const blocked = limited || deps.some(dep => dep.failed);
        entry.failed = blocked;
        const job = prepare(entry, values.list || blocked);
        if (!job) continue;
        const listed = (values.list || blocked) && entry.listed;
        const drain = liveFile && !listed ? output.follow(liveFile,
          () => discoveredSpecs(entry.resultsDir, job.files, entry, job.repeats)) : undefined;
        const part = listed || await execute(job.argv, job.manifest, controller.signal, !values.json || values.quiet || config.quiet, entry.env).finally(drain);
        status = Math.max(status, part.status);
        entry.failed ||= part.status !== 0;
        if (blocked) {
          for (const spec of part.specs) Object.assign(spec, {outcome:'skipped', attempts:[]});
          part.stats = {skipped:part.specs.length};
        }
        const specs = part.specs.map(spec => ({...spec, project:project.name, projectId:project.id}));
        collectResults(entry.resultsDir, specs, entry);
        report.specs.push(...specs);
        if (!values.list) for (const [key, count] of Object.entries(part.stats))
          report.stats[key] = (report.stats[key] ?? 0) + count;
        if (!output.begun) output.begin(specs);
        output.progress(specs);
        if (full.forbidOnly) for (const {path, titles, location} of focusedItems(entry.resultsDir, job.files)) {
          focused = true;
          status = Math.max(status, 1);
          const source = values['forbid-only'] ? "'--forbid-only' CLI flag" : "'forbidOnly' option in " +
            (configFile ? "'" + relative(cwd, configFile) + "'" : 'the Playwright configuration file');
          output.onError({message:"Error: item focused with '.only' is not allowed due to the " + source + ': "' +
            [relative(project.testDir, path), ...titles].join(' ') + '"', location:{file:path, ...location}});
        }
        if (maxFailures && !stopped && report.stats?.unexpected >= maxFailures) {
          stopped = true;
          output.onError({message:'Testing stopped early after ' + maxFailures + ' maximum allowed failures.'});
        }
      }
    } catch (error) {
      const thrown = [];
      while (error instanceof SuppressedError) {
        thrown.push(error.error);
        error = error.suppressed;
      }
      thrown.push(error);
      report.errors = thrown.map(error => ({message:error?.message ?? String(error)}));
      for (const error of thrown) output.onError(error === controller.signal.reason ? {message:error.message} : plainError(error));
      if (values.json) console.error(report.errors.map(error => error.message).join('\n'));
      status = Math.max(status, 1);
    } finally { clearTimeout(timer); rmSync(runtime, {recursive:true, force:true}); }
    if (!output.found && !report.errors && !focused && !custom && !values['pass-with-no-tests'] && !['only-changed','test-list','test-list-invert'].some(name => values[name]) && !values.shard && !full.shard) {
      if (!report.specs.length) report.errors = [{message:'No tests found'}];
      output.onError({message:'Error: No tests found' + (positionals.length ? '.\nMake sure that arguments are regular expressions matching test files.\n' +
        'You may need to escape symbols like "$" or "*" and quote the arguments.' : '')});
      if (values.json) console.error('No tests found');
      status = 1;
    }
    const before = timedOut ? 'timedout' : controller.signal.aborted ? 'interrupted' : status ? 'failed' : 'passed';
    const outcome = await output.finish(before);
    if (outcome !== before) status = outcome === 'passed' ? 0 : 1;
    if (values.json) await new Promise(done => process.stdout.write(JSON.stringify(report) + '\n', done));
    if (controller.signal.aborted) {
      // A cancelled setup can still own timers. Dispose the resources above
      // and flush the report before retiring this dedicated CLI process.
      process.exit(timedOut ? 1 : 130);
    }
    return status;
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    console.log = log;
    process.chdir(root);
    hooks.deregister();
  }
}

// Programs, files outside the folder and the options of the native runner have no project equivalent.
function nativeOnly({values, positionals}) {
  return Boolean(values.junit || values.project || values['last-failed-file']) ||
    positionals.some(arg => exists(resolve(cwd, arg))?.isFile() &&
      (!/\.[cm]?[jt]sx?$/.test(arg) || !realpathSync(resolve(cwd, arg)).startsWith(cwd + sep)));
}

// Exact paths (including spaces and regular-expression characters) take
// priority. Otherwise Playwright treats positional arguments as regexps.
function fileFilter(arg) {
  const {file:target, line, column} = parseLocation(arg);
  const path = resolve(cwd, target);
  const canonical = exists(path) && realpathSync(path);
  const pattern = canonical ? undefined : toRegExp(target);
  return {
    accepts:file => canonical ? file === canonical || file.startsWith(canonical + sep) : (pattern.lastIndex = 0, pattern.test(file)),
    line, column,
  };
}

function invocation(entry, {list, sharded, lists, changed, steps, liveFile, configFile, full, paths, tsconfig, runtime, values, remaining}) {
  const dir = full.configDir;
  const {project, options, dependency} = entry;
  const locations = Object.create(null);
  let files = projectFiles({...options, testDir:project.testDir,
    respectGitIgnore: options.respectGitIgnore ?? options.testDir === undefined},
    (_, file) => {
      if (dependency) return true;
      if (lists.include && !listedFile(lists.include, full.rootDir, file)) return false;
      const matches = paths.filter(p => p.accepts(file));
      if (!paths.length) return true;
      if (!matches.length) return false;
      if (matches.every(p => p.line)) locations[file] = matches.map(({line,column}) => ({line,column}));
      return true;
    });
  if (!files.length) return;
  if (values.shuffle) files = files.map(file => [fileHash(values.shuffle + '\x1e' + file), file]).sort(([a], [b]) => a < b ? -1 : 1).map(([, file]) => file);
  entry.resultsDir ??= mkdtempSync(join(runtime, 'project-'));
  const manifest = join(entry.resultsDir, 'project.json');
  const {webServer, ...details} = project;
  writeFileSync(manifest, JSON.stringify({
    ...details, cwd, locations, liveFile:list ? undefined : liveFile, reportSteps:steps, planned:entry.planned,
    preserveOutput:full.preserveOutput, forbidOnly:full.forbidOnly, resultsDir:entry.resultsDir, exportEnv:entry.exportEnv,
    dependency, focused:entry.focused, shuffle:values.shuffle, ...!dependency && {lists, changed},
    config:{configFile, rootDir:full.rootDir, tags:full.tags, workers:full.workers, globalTimeout:full.globalTimeout,
      maxFailures:full.maxFailures, updateSnapshots:full.updateSnapshots, metadata:full.metadata ?? {}, projects:full.projects.map(({webServer,...p}) => p)},
    configFile, configSource:tsconfig ? undefined : configFile, rootDir:full.rootDir,
    use:{baseURL:process.env.PLAYWRIGHT_TEST_BASE_URL, ...project.use},
    tsconfig:tsconfig ?? (full.tsconfig && resolve(dir, full.tsconfig)),
    filters:filters(options, dependency ? {} : values),
  }, (_, value) => {
    if (typeof value === 'function' || value instanceof RegExp) throw Error('Project fixture values must be JSON data');
    return value;
  }));
  // Two projects can run the exact same test in the same browser with
  // different settings. Keep the native last-run records separate.
  const state = values['last-failed-file'] ?? process.env.BLOOD_LAST_FAILED_FILE;
  const lastRun = state ? resolve(cwd, state) : join(project.outputDir, '.blood-last-run.json');
  const suffix = full.projects.length > 1 ? '.' + fileHash((configFile ?? dir) + '\0' + project.id).slice(0,16) : '';
  const flags = {
    'last-failed':!dependency && values['last-failed'],
    'last-failed-file':lastRun + suffix,
    browser:project.use.browserName ?? project.use.defaultBrowserType ?? 'chromium',
    workers:project.workers, retries:project.retries,
    // A shared host sends its own deadline with each test. Until then it may still be loading.
    timeout:project.timeout && !values['isolate-tests'] ? Math.max(project.timeout, 20000) : project.timeout,
    'repeat-each':dependency ? project.repeatEach : values['repeat-each'] ?? project.repeatEach,
    'max-failures':remaining,
    'fail-on-flaky-tests':values['fail-on-flaky-tests'] ?? full.failOnFlakyTests,
    'reuse-browser':!values['isolate-tests'],
    'file-workers':!values['isolate-tests'] && !values['fully-parallel'] && !options.fullyParallel,
    filter:dependency ? undefined : values.filter, shard:dependency || !sharded ? undefined : values.shard ?? (full.shard && full.shard.current + '/' + full.shard.total),
    list,
  };
  const argv = [];
  for (const [key, value] of Object.entries(flags)) {
    if (value !== undefined && value !== null && value !== false) argv.push('--' + key + (value === true ? '' : '=' + value));
  }
  return {argv:[...argv, ...files], manifest, files, repeats:Number(flags['repeat-each'])};
}

function filters(options, values) {
  const patterns = value => value == null ? [] : [value].flat().map(pattern => {
    if (!(pattern instanceof RegExp)) throw Error('Expected RegExp for grep or grepInvert');
    return [pattern.source, pattern.flags];
  });
  return {
    include:patterns(options.grep), exclude:patterns(options.grepInvert),
    cli:patterns(values.grep === undefined ? null : toRegExp(values.grep)),
    invert:patterns(values['grep-invert'] === undefined ? null : toRegExp(values['grep-invert'])),
  };
}

async function load(path) {
  return /\.c[jt]s$/.test(path) ? createRequire(import.meta.url)(path) : (await import(pathToFileURL(path).href)).default;
}

async function abortable(callback, signal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort, {once:true});
  try { return await Promise.race([callback(), stopped.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}

async function setup(config, webServer, plan, resources, signal, print) {
  const dir = config.configDir;
  async function hook(name) {
    const local = resolve(dir, name);
    const fn = await load(exists(local)?.isFile() ? local : createRequire(join(dir, 'noop.js')).resolve(name));
    if (typeof fn !== 'function') throw Error('Expected a default function in ' + name);
    return fn(config);
  }
  if (webServer?.port) process.env.PLAYWRIGHT_TEST_BASE_URL = 'http://localhost:' + webServer.port;
  for (const server of [webServer ?? []].flat()) await startServer(server, dir, resources, signal, print);
  for (const name of [config.globalTeardown ?? []].flat().reverse()) resources.defer(() => hook(name));
  for (const name of [config.globalSetup ?? []].flat()) {
    signal.throwIfAborted();
    const cleanup = await abortable(() => hook(name), signal);
    if (typeof cleanup === 'function') resources.defer(cleanup);
  }
  for (const {project} of plan)
    for (const server of project.webServer) await startServer(server, dir, resources, signal, print, 'projects[' + project.name + '].webServer');
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 2; }
