// Adapt trusted Playwright configs to the native scheduler, one invocation per project.
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { spawnSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { fastResolve, hookRequire, loadProjectModule, projectResolver } from './project-resolver.mjs';
import { closure, projectPlan, selectProjects, updateModes, workers } from './project-plan.mjs';
import { validateConfig, validateOptions } from './project-config.mjs';
import { planTest } from './report-plan.mjs';
import { interruptRunner, startServer } from './project-server.mjs';
import { shardPlan, shardWeights } from './project-shard.mjs';
import { plainError, readFailures, reporterEntries, reporters } from './project-report.mjs';
import { collectResults, discoveredSpecs, focusedItems } from './project-results.mjs';
import { PLAYWRIGHT_VERSION } from './version.js';
import { fileHash } from './test-artifacts.js';
import { applyRebaselines, sourceMethods } from './snapshot-source.js';
import { projectFiles } from './project-files.mjs';
import { changedFiles, listedFile, parseLocation, testList, toRegExp } from './project-select.mjs';
import { isCommonJS } from './module-transform.mjs';
import { hostOptions } from './preloads.mjs';

delete process.env.NODE_COMPILE_CACHE;

const [caller, ...argv] = process.argv.slice(2);
// parseArgs cannot express that the value of an option is optional. Whatever follows -- belongs to the config.
const args = [], optional = {'--only-changed':() => 'HEAD', '--shuffle':() => String(Math.floor(Math.random() * 1e9))};
for (let i = 0; i < argv.length && argv[i] !== '--'; ++i) {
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
  if (!value) return;
  const pair = value.split('/'), title = '--shard "' + value + '"';
  if (pair.length !== 2) throw Error(title + ', expected format is "current/all", 1-based, for example "3/5".');
  const [current, total] = pair.map(part => parseInt(part));
  if (!(total >= 1)) throw Error(title + ' total must be a positive number');
  if (!(current >= 1 && current <= total)) throw Error(title + ' current must be a positive number, not greater than shard total');
  return {current, total};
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
    ...(has('workers') || has('j') ? [] : ['--workers=' + Math.min(16, workers())]),
    ...argv.filter(arg => arg !== '--isolate-tests'),
  ];
}

// Every run starts with empty artifact folders, unless one holds the tests of any project.
function clearOutput({outputDir}, sources, capturesOnly = false) {
  if (!exists(outputDir)?.isDirectory()) return;
  const target = realpathSync.native(outputDir) + sep;
  if (sources.some(path => (path + sep).startsWith(outputDir + sep) || exists(path) && (realpathSync.native(path) + sep).startsWith(target))) return 'protected';
  for (const name of readdirSync(outputDir))
    if (!capturesOnly || name.startsWith('.playwright-artifacts-')) rmSync(join(outputDir, name), {recursive:true, force:true});
}

// Set while cancelled workers clean up.
let impatient;

// Keep the event loop free to drain server pipes and handle interruptions.
async function execute(argv, manifest, signal, quiet = false, inherited = {}) {
  signal.throwIfAborted();
  const env = {...process.env, BLOOD_TEST_PROJECT:manifest};
  for (const [key, value] of Object.entries(inherited)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  if (env.NODE_OPTIONS) {
    env.BLOOD_NODE_OPTIONS = env.NODE_OPTIONS;
    env.NODE_OPTIONS = hostOptions(env);
  }
  const child = spawn(runner, ['--json', '--pass-with-no-tests', ...argv], {
    cwd:root, detached:true, stdio:['inherit','pipe',quiet ? 'pipe' : 'inherit'],
    env,
  });
  const interrupt = () => {
    impatient = new AbortController();
    interruptRunner(child, impatient.signal).catch(error => console.error(error)).finally(() => { impatient = undefined; });
  };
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
    ...Object.fromEntries(['update-source-method','last-failed-file','trace','output','global-timeout','filter','timeout','retries','repeat-each','max-failures','shard','test-list','test-list-invert','only-changed','shuffle']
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
  --update-source-method METHOD
                           Change ARIA snapshots in test files: patch (default), overwrite or 3way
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
  if (configured && !exists(selected)) throw Error(selected + ' does not exist');
  const dir = configFile ? dirname(configFile) : selected;
  const tsconfig = values.tsconfig && resolve(cwd, values.tsconfig);
  if (tsconfig && !exists(tsconfig)) throw Error('--tsconfig "' + values.tsconfig + '" does not exist');
  validateOptions(values);
  const resolveProject = projectResolver(tsconfig);
  const resolveModule = (name, context, next) => {
    if (name === '@playwright/test' || name === 'playwright/test')
      return {url: new URL('./test.js', import.meta.url).href, shortCircuit: true};
    if (name === 'playwright' || name === 'playwright-core')
      return {url:new URL('./index.js', import.meta.url).href, shortCircuit:true};
    return resolveProject(name, context, fastResolve(next));
  };
  const hooks = registerHooks({load:loadProjectModule, resolve:resolveModule});
  const unhookRequire = hookRequire(resolveModule);
  const log = console.log;
  const controller = new AbortController();
  const interruption = Error('Test run interrupted');
  let output, finishing, last = -Infinity;
  const interrupt = async signal => {
    // Package managers send the signal twice.
    const now = performance.now();
    if (now - last < 1000) return;
    last = now;
    if (finishing) {
      process.off(signal, interrupt);
      process.kill(process.pid, signal);
    } else if (!controller.signal.aborted) controller.abort(interruption);
    // A later one stops a cleanup which hangs.
    else if (impatient && !impatient.signal.aborted) impatient.abort();
    else {
      finishing = output?.finish('interrupted');
      await finishing;
      process.exit(130);
    }
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    // Stdout carries the report of --json. A config may print whatever it wants.
    if (values.json) console.log = console.error;
    process.chdir(cwd);
    process.env.BLOOD_DRIVER ||= join(root, 'form-test');
    if (configFile && isCommonJS(configFile)) await import('./test.js');
    const config = configFile ? await loadConfig(configFile) : {};
    if (values['isolate-tests'] && values['reuse-browser']) throw Error('Conflicting worker options');
    if (values.browser && config.projects)
      throw Error('Cannot use --browser option when configuration file defines projects. Specify browserName in the projects instead.');
    const {plan, projects} = projectPlan(config, dir, values);
    if (!values.list && config.retryStrategy && config.retryStrategy !== 'immediate')
      process.stderr.write(`Warning: Bloodwright does not support retryStrategy '${config.retryStrategy}'. Using 'immediate' instead.\n`);
    for (const entry of plan) {
      for (const dep of [...entry.deps, ...entry.owners]) dep.exportEnv = true;
    }
    const globalTimeout = Number(values['global-timeout'] ?? config.globalTimeout ?? 0);
    const maxFailures = values['fail-fast'] ? 1 : Number(values['max-failures'] ?? config.maxFailures ?? 0);
    for (const limit of [globalTimeout, maxFailures])
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 2147483647) throw Error('Invalid timeout or failure limit');
    const full = {
      ...reporterDefaults, ...config, argv:process.argv, version:PLAYWRIGHT_VERSION, tags:[config.tag ?? []].flat(),
      forbidOnly:values['forbid-only'] ?? config.forbidOnly ?? false, fullyParallel:values['fully-parallel'] ?? config.fullyParallel ?? false,
      failOnFlakyTests:values['fail-on-flaky-tests'] ?? config.failOnFlakyTests ?? false, quiet:values.quiet ?? config.quiet ?? false,
      shard:shardOf(values.shard) ?? config.shard ?? null, metadata:{...config.metadata, ...values.shuffle && {shuffleSeed:values.shuffle}},
      webServer:Array.isArray(config.webServer) ? null : config.webServer ?? null,
      updateSnapshots:updateMode(values['update-snapshots'] ?? config.updateSnapshots ?? 'default'),
      updateSourceMethod:values['update-source-method'] ?? config.updateSourceMethod ?? 'patch',
      projects, globalTimeout, maxFailures, configFile, configDir:dir, rootDir:resolve(dir, config.testDir ?? '.'),
      workers:workers(values.workers ?? config.workers),
      filteredProjects:plan.filter(entry => entry.selected).map(entry => entry.project),
    };
    const weights = full.shard && shardWeights(process.env.PWTEST_SHARD_WEIGHTS, full.shard.total);
    if (!sourceMethods.includes(full.updateSourceMethod)) throw Error('Invalid source update method: ' + full.updateSourceMethod + '. Expected ' + sourceMethods.join(', '));
    let setting = values.reporter || config.reporter;
    // Editors and wrappers append a reporter this way without touching the arguments.
    const extra = [...values['add-reporter'] ?? [], ...process.env.PW_TEST_REPORTER ? [process.env.PW_TEST_REPORTER] : []];
    if (extra.length) {
      setting = [...setting ? reporterEntries(setting) : values.json ? [] : [[process.env.CI ? 'dot' : 'list']], ...extra.map(name => [name])];
    }
    const state = values['last-failed-file'] ?? process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE ?? process.env.BLOOD_LAST_FAILED_FILE;
    const lastRun = state ? resolve(cwd, state) : full.filteredProjects.length && join(full.filteredProjects[0].outputDir, '.last-run.json');
    const failedBefore = values['last-failed'] && lastRun ? readFailures(lastRun) : undefined;
    output = await reporters(setting, full, {...values, lastRun, locations:positionals});
    const report = { specs:[] };
    if (!values.list) report.stats = {expected:0, unexpected:0, flaky:0};
    const runtime = mkdtempSync(join(tmpdir(), 'blood-project-'));
    const liveFile = output.live ? join(runtime, 'report-events.jsonl') : undefined;
    let status = 0;
    let custom = false, stopped = false, focused = false, unmatched = false;
    let timedOut = false, phase = 'global setup';
    const timer = globalTimeout && !values.list ? setTimeout(() => {
      timedOut = true;
      controller.abort(Error('Timed out waiting ' + globalTimeout / 1000 + 's for the ' + phase + ' to run'));
    }, globalTimeout) : undefined;
    try {
      await using resources = new AsyncDisposableStack();
      const sources = [cwd, dir, ...projects.map(({testDir}) => testDir)];
      if (!values.list) for (const entry of plan) {
        if (clearOutput(entry.project, sources) === 'protected') entry.claimDir = runtime;
      }
      if (!values.list) await setup(full, config.webServer, plan, resources, controller.signal,
        values.json ? (_, text) => process.stderr.write(text) : output.onOutput);
      phase = 'test suite';
      const lists = {include:values['test-list'] && testList(resolve(cwd, values['test-list'])),
        exclude:values['test-list-invert'] && testList(resolve(cwd, values['test-list-invert']))};
      const changed = values['only-changed'] && changedFiles(values['only-changed'], dir);
      const paths = positionals.map(fileFilter);
      const prepare = (entry, list, refresh = false) => invocation(entry, {list, refresh, lists, changed, steps:output.steps, liveFile, configFile, full, paths, tsconfig, runtime, values,
        remaining:maxFailures && !values.list && !entry.owners.length ? Math.max(0, maxFailures - report.stats.unexpected) : 0});
      // The first listing applies all filters. A dependency runs in full and needs another one.
      const listProject = async entry => {
        const job = prepare(entry, true), dependency = Boolean(entry.dependency);
        if (job && (!entry.listed || entry.listed.dependency !== dependency || entry.focused && !entry.listed.focused))
          entry.listed = {...await execute(job.argv, job.manifest, controller.signal, true), dependency, focused:entry.focused};
        return job && entry.listed;
      };
      let selected = await selectProjects(plan, async entry => {
        if (!prepare(entry, true)) return !values.list && entry.deps.length && !paths.length &&
          !values.grep && !values['grep-invert'] && !values.filter && !lists.include && !lists.exclude && !changed &&
          !entry.options.grep && !entry.options.grepInvert && !full.shard && !failedBefore;
        // File selection alone needs no additional spec import.
        if (!paths.some(p => p.line) && !values.grep && !values['grep-invert'] && !values.filter && !values.shard && !full.shard &&
            !lists.include && !lists.exclude && !changed &&
            !entry.options.grep && !entry.options.grepInvert) return true;
        await listProject(entry);
        return entry.listed.status !== 0 || entry.listed.specs.length > 0;
      });
      // Reporters see every test before the first one runs. A single project
      // announces its tests on its own, which saves loading each file twice.
      const alone = output.live && !output.preprocesses && selected.length === 1 && !full.shard && !failedBefore && !values.filter;
      let refresh;
      if (!alone) {
        for (const entry of selected) await listProject(entry);
        // A focused test leaves out every other file and project.
        const focused = selected.filter(entry => entry.selected && focusedItems(entry.resultsDir, prepare(entry, true)?.files ?? []).length);
        if (focused.length && !full.forbidOnly && !values.list) {
          for (const entry of focused) entry.focused = true;
          selected = closure(selected, focused);
        }
        // All shards see the same order, whatever they shuffle.
        const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
        const order = (a, b) => compare(a.path, b.path) || a.definition.location.line - b.definition.location.line ||
          a.definition.location.column - b.definition.location.column || compare(a.title, b.title);
        let split;
        const divide = full.shard && (specs => {
          const roots = new Set(selected.filter(entry => !entry.dependency).map(entry => entry.project));
          split = shardPlan(projects.filter(project => roots.has(project)).map(project => ({
            fullyParallel:project.fullyParallel,
            specs:specs.filter(spec => spec.projectId === project.id).sort(values.shuffle ? order : () => 0),
          })), full.shard, weights);
          return split.kept;
        });
        if (divide && !output.preprocesses) {
          const own = selected.filter(entry => !entry.dependency), all = [];
          for (const entry of own) {
            const {specs} = entry.listed ?? {specs:[]};
            for (const spec of specs) spec.projectId = entry.project.id;
            collectResults(entry.resultsDir, specs, entry);
            entry.catalog = specs;
            all.push(...specs.filter(spec => spec.definition));
          }
          unmatched = !all.length;
          const kept = divide(all);
          for (const entry of own) if (entry.listed) {
            entry.planned = {};
            entry.listed.specs = entry.listed.specs.filter(spec => !spec.definition || kept.has(spec));
            for (const spec of entry.listed.specs) if (spec.definition) planTest(entry.planned, spec);
          }
          selected = closure(selected, own.filter(entry => entry.listed?.specs.length || entry.listed?.status));
        }
        // Shards stay the same, whatever failed in them.
        if (failedBefore && !output.preprocesses) for (const entry of selected.filter(entry => !entry.dependency)) {
          const specs = (await listProject(entry))?.specs ?? [];
          collectResults(entry.resultsDir, specs, entry);
          entry.catalog ??= specs;
          entry.planned = {};
          for (const spec of specs) if (failedBefore.has(spec.id)) planTest(entry.planned, spec);
          if (entry.listed) entry.listed.specs = specs.filter(spec => spec.error || entry.planned[spec.path]?.[spec.title]?.[spec.repeat ?? 0]);
        }
        if (failedBefore && !output.preprocesses) {
          selected = closure(selected, selected.filter(entry => !entry.dependency &&
            (entry.listed?.status || entry.listed?.specs.length)));
        }
        const catalog = [];
        for (const entry of selected) {
          const listed = await listProject(entry);
          if (!listed) continue;
          const specs = listed.specs.map(spec => ({...spec, project:entry.project.name, projectId:entry.project.id}));
          collectResults(entry.resultsDir, specs, entry);
          entry.catalog ??= specs;
          catalog.push(...specs);
        }
        const dependencies = new Set(selected.filter(entry => entry.dependency).map(entry => entry.project.id));
        // Setup can add, replace or remove files. Compare the full catalog before
        // applying the previous shard or reporter selection to the new tests.
        refresh = async entry => {
          const id = entry.project.id;
          const previous = entry.catalog ?? [];
          const listing = prepare(entry, true, true);
          const specs = listing ? (await execute(listing.argv, listing.manifest, controller.signal, true, entry.env)).specs : [];
          for (const spec of specs) Object.assign(spec, {project:entry.project.name, projectId:id});
          collectResults(entry.resultsDir, specs, entry);
          const signature = items => JSON.stringify(items.map(spec => [spec.id, spec.definition]));
          if (signature(previous) === signature(specs)) return;
          const partition = split && (items => split.refresh(values.shuffle ? [...items].sort(order) : items, entry.project.fullyParallel));
          entry.planned = await output.refresh(id, specs, dependencies, partition, failedBefore);
        };
        if (failedBefore || output.preprocesses) {
          // Discovery failures have no test object for preprocess to select.
          // Report them once and do not import the failed modules again.
          for (const entry of selected) {
            if (entry.listed?.status) status = 1;
            const errors = entry.catalog?.filter(spec => spec.error && !spec.definition) ?? [];
            if (!errors.length) continue;
            entry.discoveryErrors = new Set(errors.map(spec => spec.path));
            status = 1;
            output.progress(errors);
            if (!values.list) report.stats.unexpected += errors.length;
            report.specs.push(...(values.list ? errors : errors.map(spec => ({...spec, outcome:'unexpected', attempts:[]}))));
          }
        }
        if (!output.preprocesses) output.begin(catalog, dependencies);
        else {
          unmatched = !catalog.some(spec => !dependencies.has(spec.projectId));
          const {changes, customShards} = await output.preprocess(catalog, dependencies, left => {
            selected = closure(selected, selected.filter(entry => !entry.dependency &&
              (entry.discoveryErrors || left.has(entry.project.id) || !entry.listed && entry.deps.length)));
            return new Set(selected.map(entry => entry.project.id));
          }, divide, failedBefore);
          custom = customShards;
          for (const entry of selected) entry.planned = changes.get(entry.project.id);
        }
      }
      for (const entry of selected) {
        const {project, deps} = entry;
        entry.env = Object.assign(Object.create(null), ...[...deps, ...entry.owners].map(dep => dep.env));
        const limited = !values.list && maxFailures > 0 && report.stats.unexpected >= maxFailures && !entry.owners.length;
        const blocked = limited || deps.some(dep => dep.failed);
        entry.failed = blocked || Boolean(entry.discoveryErrors);
        if (!values.list && !blocked && deps.length) await refresh?.(entry);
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
        const specs = part.specs.filter(spec => !entry.discoveryErrors?.has(spec.path))
          .map(spec => ({...spec, project:project.name, projectId:project.id}));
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
      if (!values.list && full.filteredProjects.length) {
        const {outputDir} = full.filteredProjects[0];
        const roots = [cwd, dir, ...projects.flatMap(project => [project.testDir, project.outputDir])];
        const applied = applyRebaselines(join(runtime, 'rebaselines.jsonl'), {method:full.updateSourceMethod, outputDir, cwd, safe(path) {
          if (!roots.some(root => (resolve(path) + sep).startsWith(root + sep))) throw Error('Cannot update a file outside of the project: ' + path);
          return resolve(path);
        }});
        if (applied.output) output.onOutput('stderr', applied.output);
        for (const message of applied.errors) {
          status = Math.max(status, 1);
          output.onError({message:'Error: ' + message});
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
      for (const error of thrown) if (error !== interruption) output.onError(error === controller.signal.reason ? {message:error.message} : plainError(error));
      if (values.json) console.error(report.errors.map(error => error.message).join('\n'));
      status = Math.max(status, 1);
    } finally {
      clearTimeout(timer);
      rmSync(runtime, {recursive:true, force:true});
      if (!values.list) for (const {project} of plan) clearOutput(project, [cwd, dir, ...projects.map(({testDir}) => testDir)], true);
    }
    if (!output.found && !report.errors && !focused && !custom && !values['pass-with-no-tests'] && !['only-changed','test-list','test-list-invert'].some(name => values[name]) && (!full.shard || unmatched)) {
      if (!report.specs.length) report.errors = [{message:'No tests found'}];
      output.onError({message:'Error: No tests found' + (positionals.length ? '.\nMake sure that arguments are regular expressions matching test files.\n' +
        'You may need to escape symbols like "$" or "*" and quote the arguments.' : '')});
      if (values.json) console.error('No tests found');
      status = 1;
    }
    const before = timedOut ? 'timedout' : controller.signal.aborted ? 'interrupted' : status ? 'failed' : 'passed';
    const outcome = await (finishing ??= output.finish(before));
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
    hooks.deregister(); unhookRequire();
  }
}

// Programs, files outside the folder and the options of the native runner have no project equivalent.
function nativeOnly({values, positionals}) {
  return Boolean(values.junit || values.project) ||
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

function invocation(entry, {list, refresh, lists, changed, steps, liveFile, configFile, full, paths, tsconfig, runtime, values, remaining}) {
  const dir = full.configDir;
  const {project, options, dependency} = entry;
  const locations = Object.create(null);
  let files = projectFiles({...options, testDir:project.testDir,
    respectGitIgnore: options.respectGitIgnore ?? options.testDir === undefined},
    (_, file) => {
      if (entry.discoveryErrors?.has(file)) return false;
      if (dependency) return true;
      if (lists.include && !listedFile(lists.include, full.rootDir, file)) return false;
      const matches = paths.filter(p => p.accepts(file));
      if (!paths.length) return true;
      if (!matches.length) return false;
      if (matches.every(p => p.line)) locations[file] = matches.map(({line,column}) => ({line,column}));
      return true;
    });
  const repeats = dependency ? options.repeatEach ?? 1 : project.repeatEach;
  if (!files.length || !repeats) return;
  if (values.shuffle) files = files.map(file => [fileHash(values.shuffle + '\x1e' + file), file]).sort(([a], [b]) => a < b ? -1 : 1).map(([, file]) => file);
  entry.resultsDir ??= mkdtempSync(join(runtime, 'project-'));
  const manifest = join(entry.resultsDir, 'project.json');
  const {webServer, ...details} = project;
  const workerCount = Math.min(16, values.workers === undefined ? project.workers ?? full.workers : full.workers);
  writeFileSync(manifest, JSON.stringify({
    ...details, cwd, workerCount, claimDir:entry.claimDir, rebaselines:join(runtime, 'rebaselines.jsonl'), locations, liveFile:list ? undefined : liveFile, reportSteps:steps, planned:refresh ? undefined : entry.planned,
    preserveOutput:full.preserveOutput, forbidOnly:full.forbidOnly, resultsDir:entry.resultsDir, exportEnv:entry.exportEnv,
    retryRules:entry.retryRules, dependency, focused:!dependency && entry.focused, listAll:values.list, shuffle:values.shuffle, ...!dependency && {lists, changed},
    config:{configFile, argv:full.argv, rootDir:full.rootDir, tags:full.tags, workers:full.workers, globalTimeout:full.globalTimeout,
      maxFailures:full.maxFailures, updateSnapshots:full.updateSnapshots, metadata:full.metadata ?? {}, projects:full.projects.map(({webServer,...p}) => p)},
    configFile, configSource:tsconfig ? undefined : configFile, rootDir:full.rootDir,
    use:{baseURL:process.env.PLAYWRIGHT_TEST_BASE_URL, ...project.use},
    tsconfig:tsconfig ?? (full.tsconfig && resolve(dir, full.tsconfig)),
    filters:filters(options, dependency ? {} : values),
  }, (_, value) => {
    if (typeof value === 'function' || value instanceof RegExp) throw Error('Project fixture values must be JSON data');
    return value;
  }));
  const flags = {
    // The reporters keep the record of the whole run, see lastRunReporter.
    'last-failed-file':join(entry.resultsDir, 'native-last-run.json'),
    browser:project.use.browserName ?? project.use.defaultBrowserType ?? 'chromium',
    // shortcut: 16 workers at most, raise it together with the native runner.
    workers:workerCount, retries:project.retries,
    // A shared host sends its own deadline with each test. Until then it may still be loading.
    timeout:project.timeout && !values['isolate-tests'] ? Math.max(project.timeout, 20000) : project.timeout,
    'repeat-each':repeats,
    'max-failures':remaining,
    'fail-on-flaky-tests':values['fail-on-flaky-tests'] ?? full.failOnFlakyTests,
    'reuse-browser':!values['isolate-tests'],
    'file-workers':!values['isolate-tests'] && !values['fully-parallel'] && !options.fullyParallel,
    filter:dependency ? undefined : values.filter,
    list,
  };
  const argv = [];
  for (const [key, value] of Object.entries(flags)) {
    if (value !== undefined && value !== null && value !== false) argv.push('--' + key + (value === true ? '' : '=' + value));
  }
  return {argv:[...argv, ...files], manifest, files, repeats};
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

async function loadConfig(path) {
  // Tests cannot be declared in a config.
  process.env.BLOOD_INLINE_CONFIG = '1';
  let config;
  try { config = await load(path); } finally { delete process.env.BLOOD_INLINE_CONFIG; }
  if (config && typeof config === 'object' && 'default' in config) config = config.default;
  validateConfig(path, config);
  return config;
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
    if (typeof fn !== 'function') throw Error(relative(cwd, exists(local) ? local : name) + ': file must export a single function.');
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
catch (error) { const {stack, value} = plainError(error); console.error(stack ?? value); process.exitCode = 1; }
