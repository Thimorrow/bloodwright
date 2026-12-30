// Connect the native runner to reporters. The host journals every attempt while
// it runs. Attempts it could not record come from the final native report.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { diagnosticText } from './diagnostics.mjs';
import { maxRetries } from './project-config.mjs';
import { packageRoot } from './project-files.mjs';
import { followEvents } from './report-live.mjs';
import { failureReport, htmlArchive, onlyFailures } from './report-filter.mjs';
import { perfettoPath, writePerfetto } from './report-perfetto.mjs';
import { junit } from './report-junit.mjs';
import { htmlReport } from './project-output.mjs';
import { keepProjects, keepTests, planTest, testRun } from './report-plan.mjs';
import { declaredStatus, describeError, jsonView, makeSuite, makeTest, reportData } from './report-model.mjs';
import { DotReporter, FailuresReporter, GitHubReporter, LineReporter, ListReporter, ListingReporter } from './report-terminal.mjs';

const terminals = {list:ListReporter, line:LineReporter, dot:DotReporter, failures:FailuresReporter};
const files = ['json','junit','html','blob','perfetto'];
const statuses = ['passed','failed','timedout','interrupted'];

// Default folders belong to the package, configured ones to the config.
const outputFolder = (name, dir, configured) => configured ? resolve(dir, configured) : resolve(packageRoot(dir) ?? process.cwd(), name);

// Runs which select different tests get different file names. JSON.stringify leaves out what was not given.
function selectionName(values, tags) {
  const sha1 = value => createHash('sha1').update(value).digest('hex');
  const list = path => path && sha1(readFileSync(resolve(path)));
  const command = JSON.stringify({locations:values.locations?.length ? values.locations : undefined, grep:values.grep, grepInvert:values['grep-invert'],
    onlyChanged:values['only-changed'], filter:values.filter, tags:tags?.length ? tags.join(' ') : undefined,
    testList:list(values['test-list']), testListInvert:list(values['test-list-invert'])});
  return [...values.project ?? [], ...command === '{}' ? [] : [sha1(command).slice(0, 7)]].join('-');
}

function blobPath(dir, options = {}, shard, selection) {
  for (const key of Object.keys(options))
    if (!['outputDir','outputFile','fileName'].includes(key)) throw Error('Unsupported blob reporter option: ' + key);
  const env = process.env;
  if (env.PLAYWRIGHT_BLOB_OUTPUT_FILE) return resolve(env.PLAYWRIGHT_BLOB_OUTPUT_FILE);
  if (options.outputFile) return resolve(dir, options.outputFile);
  const folder = env.PLAYWRIGHT_BLOB_OUTPUT_DIR ? resolve(env.PLAYWRIGHT_BLOB_OUTPUT_DIR) :
    outputFolder('blob-report', dir, options.outputDir);
  const name = selection ? '-' + selection.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-') : '';
  const suffix = shard ? '-' + String(shard.current).padStart(String(shard.total).length, '0') : '';
  return resolve(folder, env.PLAYWRIGHT_BLOB_OUTPUT_NAME ?? options.fileName ?? ('report' + name + suffix + '.zip'));
}

// The environment wins over the config, and only its paths start in the working directory.
function outputPath(name, options = {}, dir) {
  const env = key => process.env['PLAYWRIGHT_' + name.toUpperCase() + '_OUTPUT_' + key];
  if (env('FILE')) return resolve(env('FILE'));
  if (options.outputFile) return resolve(dir, options.outputFile);
  const fileName = env('NAME') ?? options.fileName;
  if (fileName) return resolve(env('DIR') ? resolve(env('DIR')) : resolve(dir, options.outputDir ?? '.'), fileName);
}

function junitEnvironment() {
  const prefix = 'PLAYWRIGHT_JUNIT_';
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith(prefix))
    .map(([key, value]) => [key.slice(prefix.length), value]));
}

// Where a reporter writes its file, to notice two of them with the same target.
export function reportTarget(name, options = {}, dir) {
  if (name === 'json' || name === 'junit') return outputPath(name, options, dir);
  if (name === 'html') return outputFolder('playwright-report', dir, options.outputFolder);
  if (name === 'blob') return blobPath(dir, options);
  if (name === 'perfetto') return perfettoPath(process.env, dir, options.outputFile, process.cwd());
}

// Reports which are written once, from the finished data.
function fileReporter(name, options = {}, {dir, mode, data, selection}) {
  const path = name === 'json' || name === 'junit' ? outputPath(name, options, dir) : undefined;
  return {
    version:() => 'v2',
    printsToStdio:() => ['json','junit'].includes(name) && !path,
    onConfigure(config) { this.config = config; },
    async onEnd(result) {
      let report = data(result);
      if (name === 'blob') return (await import('./project-blob.mjs')).writeBlob(blobPath(dir, options, this.config.shard, selection), report, path => resolve(path), {status:result.status});
      if (name === 'perfetto') return writePerfetto(perfettoPath(process.env, dir, options.outputFile, process.cwd()), report);
      const filtered = onlyFailures(name, options, process.env, mode === 'list');
      if (filtered) report = failureReport(report);
      if (name === 'html') return htmlReport(report, outputFolder('playwright-report', dir, options.outputFolder), await htmlArchive(report));
      const text = name === 'json' ? JSON.stringify(jsonView(report), null, 2) + '\n' :
        junit(report, {options, onlyFailures:filtered, env:junitEnvironment(), configDir:dir, cwd:process.cwd(), path}, path => path);
      if (!path) return void process.stdout.write(text);
      mkdirSync(dirname(path), {recursive:true});
      writeFileSync(path, text);
    },
  };
}

// Our own frames say nothing about the user's config, hooks or reporters.
export function plainError(error) {
  if (!(error instanceof Error)) return {value:String(error)};
  const message = error.name + ': ' + error.message;
  const own = [import.meta.dirname, pathToFileURL(import.meta.dirname).href].map(path => path + '/');
  const frames = (error.stack ?? '').split('\n').filter(line => /^ {4}at /.test(line) && !/[( ]node:/.test(line) && !own.some(path => line.includes(path)));
  return {message, stack:[message, ...frames].join('\n')};
}

// Version 1 receives the config with onBegin and nothing before it.
function modern(reporter) {
  if (reporter.version?.() === 'v2') return reporter;
  let config, early = [];
  const later = method => (...args) => early ? void early.push([method, args]) : reporter[method]?.(...args);
  return {
    onConfigure(value) { config = value; },
    printsToStdio:() => reporter.printsToStdio?.() ?? true,
    ...(reporter.preprocess && {preprocess:params => reporter.preprocess(params)}),
    onBegin(suite) {
      const pending = early;
      early = undefined;
      const result = reporter.onBegin?.(config, suite);
      for (const [method, args] of pending) reporter[method]?.(...args);
      return result;
    },
    ...Object.fromEntries(['onStdOut','onStdErr','onError'].map(method => [method, later(method)])),
    ...Object.fromEntries(['onTestBegin','onTestEnd','onStepBegin','onStepEnd','onEnd','onExit']
      .map(method => [method, (...args) => reporter[method]?.(...args)])),
  };
}

// The record for --last-failed, in Playwright's format.
function lastRunReporter(path) {
  let root, config;
  const missed = test => test.outcome() === 'skipped' && !test.results.some(({status}) => status === 'interrupted') &&
    (!test.results.length || test.expectedStatus !== 'skipped');
  return {
    printsToStdio:() => false,
    onConfigure(value) { config = value; },
    onBegin(suite) { root = suite; },
    onEnd({status}) {
      const failedTests = root?.allTests().filter(test => !test.ok() || missed(test) || config.failOnFlakyTests && test.outcome() === 'flaky').map(test => test.id) ?? [];
      mkdirSync(dirname(path), {recursive:true});
      writeFileSync(path, JSON.stringify({status, failedTests}, undefined, 2));
    },
  };
}

export function readFailures(path) {
  try { return new Set(JSON.parse(readFileSync(path, 'utf8')).failedTests); }
  catch { /* Without a usable record every test runs. */ }
}

export function reporterEntries(setting) {
  return Array.isArray(setting) ? setting.map(entry => [entry].flat()) : setting.split(',').map(name => [name]);
}

// A running report. It owns the tree of tests and calls every reporter in order.
export async function createReport(setting, mode, {configDir:dir, silent, lastRun, selection}) {
  const startTime = new Date(), start = performance.now();
  const errors = [];
  let config, data, root, tests = new Map(), broken = false, finished;
  const context = {dir, mode, selection, data:result => finished ??= data ?? reportData(config, root, errors, startTime, result.duration)};
  const reporters = [];
  const steps = setting.some(([name]) => name !== 'null' && name !== 'junit');
  for (const [name, options] of setting) {
    if (name === 'null') reporters.push({printsToStdio:() => false});
    else if (Object.hasOwn(terminals, name)) reporters.push(mode === 'list' ? new ListingReporter() : new terminals[name](options));
    else if (name === 'github') reporters.push(new GitHubReporter(options));
    else if (files.includes(name)) reporters.push(fileReporter(name, options, context));
    else {
      if (name === 'coverage') throw Error('Unsupported built-in reporter: ' + name);
      const local = resolve(dir, name);
      const path = statSync(local, {throwIfNoEntry:false})?.isFile() ? local : createRequire(resolve(dir, 'noop.js')).resolve(name[0] === '.' ? local : name);
      let Reporter = await import(pathToFileURL(path).href);
      while (Reporter && typeof Reporter === 'object' && 'default' in Reporter) Reporter = Reporter.default;
      if (typeof Reporter !== 'function') throw Error('Reporter "' + name + '" must export a class');
      reporters.push(modern(new Reporter({configDir:dir, _mode:mode, ...options})));
    }
  }
  const prints = reporters.some(reporter => reporter.printsToStdio?.() ?? true);
  // Someone who only writes files or posts annotations still wants to see progress.
  if (reporters.length && !prints && !silent && !setting.some(([name]) => name === 'null') && mode !== 'merge')
    reporters.unshift(mode === 'list' ? new ListingReporter() : process.env.CI ? new DotReporter() : new LineReporter());

  if (lastRun && mode === 'test') reporters.push(lastRunReporter(lastRun));

  function fail(error) {
    broken = true;
    call('onError', describeError(plainError(error), config.rootDir));
  }
  function call(method, ...args) {
    for (const reporter of reporters) {
      try {
        const result = reporter[method]?.(...args);
        result?.catch?.(error => method === 'onError' ? broken = true : fail(error));
      } catch (error) {
        if (method === 'onError') broken = true;
        else fail(error);
      }
    }
  }
  // Merged reports are complete from the start and bring their own data.
  function configure(value, merged) {
    config = value;
    data = merged;
    call('onConfigure', config);
  }
  function begin(suite) {
    root = suite;
    for (const test of root.allTests()) tests.set(test.id, test);
    call('onBegin', root);
  }
  // A setup project can change the files of a project that has not run yet.
  // Keep the root passed to onBegin and the results of all completed projects.
  function replaceProject(id, suite) {
    const previous = root.suites.find(item => item.project().id === id);
    for (const test of previous?.allTests() ?? []) tests.delete(test.id);
    for (const list of [root._entries, root.suites]) {
      const index = previous ? list.indexOf(previous) : list.length;
      list.splice(index, previous ? 1 : 0, ...suite ? [suite] : []);
    }
    if (suite) {
      suite.parent = root;
      for (const test of suite.allTests()) tests.set(test.id, test);
    }
  }
  async function preprocess(suite, run) {
    for (const reporter of reporters) await reporter.preprocess?.({config, suite, testRun:run});
  }
  function onError(error, worker) {
    error = describeError(error, config.rootDir);
    errors.push(worker ? {...error, worker} : error);
    call('onError', error, worker);
  }
  function output(stream, chunk, test, result) {
    result?.[stream].push(chunk);
    call(stream === 'stdout' ? 'onStdOut' : 'onStdErr', chunk, test, result);
  }
  const chunk = ({text, buffer}) => text ?? Buffer.from(buffer, 'base64');
  const position = result => ({stdout:result.stdout.length, stderr:result.stderr.length});

  function beginAttempt(test, {retry, workerIndex, parallelIndex, startTime}) {
    const result = {retry, workerIndex, parallelIndex, startTime:new Date(startTime ?? Date.now()), duration:-1, status:'skipped',
      stdout:[], stderr:[], errors:[], attachments:[], steps:[], annotations:[]};
    test.results.push(result);
    call('onTestBegin', test, result);
    return {test, result, steps:new Map()};
  }
  function addAttachments(attempt, items, step) {
    for (const {body, ...item} of items) {
      const attachment = {...item, body:body === undefined ? undefined : Buffer.from(body, 'base64')};
      attempt.result.attachments.push(attachment);
      step?.attachments.push(attachment);
    }
  }
  function beginStep({test, result, steps}, data) {
    const parent = steps.get(data.parent);
    const step = {title:data.title, subtitle:data.subtitle, params:data.params, category:data.category ?? 'test.step', location:data.location,
      parent, startTime:new Date(data.startTime), duration:-1, steps:[], attachments:[], annotations:[],
      titlePath:() => [...parent?.titlePath() ?? [], data.title]};
    Object.defineProperty(step, '_begin', {value:position(result)});
    (parent ?? result).steps.push(step);
    steps.set(data.id, step);
    call('onStepBegin', test, result, step);
  }
  function endStep({test, result, steps}, data) {
    const step = steps.get(data.id);
    if (!step || step.duration >= 0) return;
    if (data.error) step.error = describeError(data.error, config.rootDir, test.location.file);
    Object.assign(step, {title:data.title ?? step.title, location:data.location ?? step.location,
      duration:data.duration ?? 0, annotations:data.annotations ?? []});
    Object.defineProperty(step, '_end', {value:position(result)});
    call('onStepEnd', test, result, step);
  }
  function endAttempt(attempt, {status, expectedStatus = 'passed', duration, annotations = [], timeout, errors = [], attachments = [], unexpected}, notify = true) {
    const {test, result, steps} = attempt;
    // A worker which died leaves its steps open.
    for (const id of [...steps.keys()].reverse()) endStep(attempt, {id});
    // The host reports attachments as they arrive. A lost one is part of the final list.
    addAttachments(attempt, attachments.slice(result.attachments.length));
    // Reporters word an unexpected pass themselves.
    if (status === 'passed' && expectedStatus === 'failed') errors = [];
    errors = errors.map(error => describeError(error, config.rootDir, test.location.file));
    Object.assign(test, {expectedStatus, annotations, timeout:timeout ?? test.timeout});
    Object.assign(result, {status, duration, annotations, errors, error:errors[0]});
    if (unexpected) result.unexpected = true;
    if (notify) call('onTestEnd', test, result);
  }
  // Replay an attempt which nobody could follow.
  function replay(test, data) {
    const attempt = beginAttempt(test, data), {result} = attempt;
    const written = {stdout:0, stderr:0};
    function streams(until) {
      for (const stream of ['stdout','stderr'])
        for (const limit = until?.[stream] ?? data[stream].length; written[stream] < limit; ++written[stream])
          output(stream, chunk(data[stream][written[stream]]), test, result);
    }
    function visit(steps, parent) {
      for (const step of steps ?? []) {
        const id = randomUUID();
        streams(step.begin ?? written);
        beginStep(attempt, {...step, id, parent});
        visit(step.steps, id);
        streams(step.end ?? written);
        const own = (step.attachmentIndices ?? []).filter(index => data.attachments[index]);
        for (const index of own) {
          addAttachments(attempt, data.attachments.slice(result.attachments.length, index + 1));
          attempt.steps.get(id).attachments.push(result.attachments[index]);
        }
        endStep(attempt, {...step, id});
      }
    }
    visit(data.steps);
    streams();
    endAttempt(attempt, data);
    return attempt;
  }
  return {
    steps, prints, configure, replaceProject, preprocess, preprocesses:reporters.some(reporter => reporter.preprocess), begin, onError, output, replay, beginAttempt, beginStep, endStep, addAttachments, endAttempt, chunk,
    test:id => tests.get(id), get begun() { return Boolean(root); }, get root() { return root; }, get broken() { return broken; },
    async end(status, timing = {startTime, duration:performance.now() - start}) {
      if (!root) begin(makeSuite('root', ''));
      const result = {status, ...timing};
      for (const reporter of reporters) {
        try {
          const answer = await reporter.onEnd?.(result);
          if (answer?.status === undefined) continue;
          if (!statuses.includes(answer.status)) throw Error('Invalid reporter status');
          result.status = answer.status;
        } catch (error) { fail(error); }
      }
      for (const reporter of reporters) {
        try { await reporter.onExit?.(); } catch (error) { fail(error); }
      }
      return broken && result.status === 'passed' ? 'failed' : result.status;
    },
  };
}

// The way to a file which cannot be loaded leads through this runner and Node.js.
const userFrames = error => typeof error !== 'string' ? error :
  error.replace(/^ +at .*\n?/gm, line => /[( ]node:/.test(line) || line.includes(import.meta.dirname + '/') ? '' : line).trimEnd();

// A stuck or crashed worker cannot describe its own end.
function hostError({status, error, timeout}) {
  if (status === 'timedOut') return ['Test timeout of ' + timeout + 'ms exceeded.'];
  const [, exit] = /^Test host disconnected: (worker process exited unexpectedly.*)/.exec(error) ?? [];
  if (exit) return ['Error: ' + exit];
}

// The host of an isolated test prints its errors after the output of the test.
function ownOutput({stderr, errors}) {
  const printed = errors?.length ? errors.map(diagnosticText).join('\n\n') : '';
  return printed && stderr?.trimEnd().endsWith(printed.trimEnd()) ? stderr.trimEnd().slice(0, -printed.trimEnd().length) : stderr;
}

const native = {expectedFailure:'failed', unexpectedPass:'passed'};

// Build the observable tree from the metadata which discovery left behind.
// Dependencies come first, the latest addition in front.
function modelFromSpecs(config, specs, dependencies = new Set()) {
  const root = makeSuite('root', ''), suites = new Map();
  const suite = (key, create, mode) => {
    if (!suites.has(key)) {
      suites.set(key, create());
      Object.defineProperty(suites.get(key), '_mode', {value:mode});
    }
    return suites.get(key);
  };
  // Discovery order is by project. Reporters see projects in the order of the config.
  const order = [...config.projects.filter(({id}) => dependencies.has(id)).reverse(), ...config.projects.filter(({id}) => !dependencies.has(id))];
  for (const project of order) for (const spec of specs) {
    if (spec.projectId !== project.id || !spec.definition) continue;
    const {groups, title, annotations, parallel, mode, retryRules} = spec.definition, repeat = spec.repeat ?? 0;
    let parent = suite(project.id, () => makeSuite('project', project.name, root, undefined, project), project.fullyParallel ? 'parallel' : undefined), key = project.id;
    const place = site => ({file:site?.file ?? spec.path, line:site?.line ?? 0, column:site?.column ?? 0});
    key = JSON.stringify([key, spec.path, repeat]);
    const file = parent;
    parent = suite(key, () => makeSuite('file', relative(project.testDir, spec.path), file, {file:spec.path, line:0, column:0}, project), mode);
    for (const group of groups) {
      const outer = parent;
      key = JSON.stringify([key, group.title, group.location]);
      parent = suite(key, () => makeSuite('describe', group.title, outer, place(group.location), project), group.mode);
    }
    const test = makeTest(parent, {title, location:place(spec.location), id:spec.id, tags:spec.tags ?? [], annotations:[...annotations], timeout:project.timeout,
      expectedStatus:declaredStatus(annotations), retries:maxRetries(retryRules), repeatEachIndex:repeat});
    Object.defineProperty(test, '_parallel', {value:Boolean(parallel)});
    Object.defineProperty(test, '_planned', {value:[]});
    Object.defineProperty(test, '_spec', {value:spec});
  }
  return root;
}

// Workers which can have something to do at the same time.
function usefulWorkers(config, root) {
  const groups = new Set(root.allTests().map(test => test._parallel ? test :
    JSON.stringify([test.parent.project().id, test.location.file, test.repeatEachIndex])));
  return Math.max(1, Math.min(config.workers, groups.size));
}

export async function reporters(setting, config, values) {
  const entries = reporterEntries(setting ?? (values.json ? 'null' : process.env.CI ? 'dot' : 'list'));
  if (values.list && !values.json && !entries.some(([name]) => Object.hasOwn(terminals, name))) entries.unshift(['list']);
  // With --json the terminal belongs to the report on stdout.
  const report = await createReport(entries.filter(([name]) => !values.json || !Object.hasOwn(terminals, name) && name !== 'github'),
    values.list ? 'list' : 'test', {configDir:config.configDir, silent:values.json, lastRun:values.lastRun, selection:selectionName(values, config.tags)});
  report.configure(config);
  const attempts = new Map(), pending = new Map();
  const key = (id, retry) => id + ':' + retry;
  function begin(specs, dependencies) { announce(modelFromSpecs(config, specs, dependencies)); }
  function announce(root) {
    config.metadata = {...config.metadata, actualWorkers:usefulWorkers(config, root)};
    report.begin(root);
  }
  function onEvent(event) {
    if (event.type === 'error') {
      const {workerIndex, parallelIndex, error} = event;
      return report.onError(error, {workerIndex, parallelIndex, project:config.projects.find(({id}) => id === event.project)});
    }
    const id = key(event.testId, event.retry);
    const previous = key(event.testId, event.retry - 1);
    // Import failures can precede even the first begin event.
    if (event.retry > 0 && !attempts.get(previous)?.done) {
      if (!pending.has(previous)) pending.set(previous, []);
      pending.get(previous).push(event);
      return;
    }
    if (event.type === 'begin') {
      const test = report.test(event.testId);
      if (test) attempts.set(id, report.beginAttempt(test, event));
      return;
    }
    const attempt = attempts.get(id);
    if (event.stream) report.output(event.stream, report.chunk(event), attempt?.test, attempt?.result);
    if (!attempt || attempt.done) return;
    if (event.type === 'step') report.beginStep(attempt, event);
    else if (event.type === 'stepEnd') report.endStep(attempt, event);
    else if (event.type === 'attach') report.addAttachments(attempt, event.attachments, attempt.steps.get(event.step));
    else if (event.finished) {
      attempt.done = true;
      report.endAttempt(attempt, {...event, errors:event.details});
    }
  }
  async function prepareTests(specs, dependencies, divide, failedBefore) {
    const root = modelFromSpecs(config, specs, dependencies), run = testRun(root, dependencies);
    try { await report.preprocess(root, run.api); } finally { run.close(); }
    if (divide && !run.customShards) keepTests(root, divide(root.allTests().map(test =>
      Object.assign(test._spec, {annotated:test._planned}))), dependencies);
    // Shards stay the same, whatever failed in them.
    if (failedBefore) keepTests(root, new Set(specs.filter(spec => failedBefore.has(spec.id))), dependencies);
    return {root, customShards:run.customShards};
  }
  return {
    live:!values['isolate-tests'] && !values.list,
    steps:report.steps, begin,
    preprocesses:report.preprocesses && !values.list,
    async refresh(projectId, specs, dependencies, divide, failedBefore) {
      const {root} = await prepareTests(specs, dependencies, divide, failedBefore);
      report.replaceProject(projectId, root.suites[0]);
      const files = {};
      for (const test of root.allTests()) planTest(files, test._spec, test._planned);
      return files;
    },
    // Reporters may still change the plan. The answer tells which tests of a file are left and what was declared on them.
    async preprocess(specs, dependencies, keep, divide, failedBefore) {
      const {root, customShards} = await prepareTests(specs, dependencies, divide, failedBefore);
      keepProjects(root, keep(new Set(root.allTests().map(test => test.parent.project().id))));
      const changes = new Map(specs.map(spec => [spec.projectId, {}]));
      for (const test of root.allTests()) planTest(changes.get(test._spec.projectId), test._spec, test._planned);
      announce(root);
      return {changes, customShards};
    }, onError:report.onError, onOutput:report.output,
    get begun() { return report.begun; },
    get found() { return Boolean(report.root?.allTests().length); },
    // The first attempt starts after discovery, whose metadata then is complete.
    follow(file, discovered) {
      writeFileSync(file, '', {mode:0o600});
      return followEvents(file, event => {
        if (!report.begun && event.type === 'begin') begin(discovered());
        onEvent(event);
      });
    },
    progress(specs) {
      for (const spec of specs) {
        const test = report.test(spec.id);
        if (!test) {
          // The file could not be loaded.
          const failed = (spec.problems ?? spec.attempts?.map(attempt => attempt.errors?.[0] ?? (attempt.stderr || attempt.error)) ?? []).map(userFrames);
          for (const error of failed.length ? failed : [spec.error]) if (error) report.onError(error);
          continue;
        }
        for (const item of spec.attempts ?? []) {
          const id = key(spec.id, item.retry);
          let attempt = attempts.get(id);
          const status = native[item.status] ?? item.status;
          // Shutdown can turn a completed callback into a failed attempt.
          if (attempt?.done && attempt.result.status === status && item.error !== 'Test host failed during teardown') continue;
          // Without a structured error stderr is the message, so it is no output as well.
          const errors = item.errors?.length ? item.errors : hostError(item);
          const failure = errors ?? (item.error ? [item.stderr || item.error] : []);
          const text = value => value ? [{text:value}] : [];
          const data = {...item, status, errors:failure,
            unexpected:item.unexpected || item.error === 'Test host failed during teardown', attachments:item.attachments ?? [],
            annotations:item.annotations ?? test.annotations, expectedStatus:item.expectedStatus ?? test.expectedStatus,
            stdout:text(item.stdout), stderr:item.error && !errors ? [] : text(ownOutput(item))};
          if (attempt) report.endAttempt(attempt, data, !attempt.done);
          else {
            attempt = report.replay(test, data);
            attempts.set(id, attempt);
          }
          attempt.done = true;
          const queued = pending.get(id);
          pending.delete(id);
          queued?.forEach(onEvent);
        }
      }
    },
    finish(status) {
      if (status === 'interrupted' || status === 'timedout') {
        const interrupt = attempt => {
          if (attempt.done) return;
          attempt.done = true;
          report.endAttempt(attempt, {status:'interrupted', expectedStatus:attempt.test.expectedStatus,
            annotations:attempt.test.annotations, duration:Date.now() - attempt.result.startTime});
        };
        for (const attempt of attempts.values()) interrupt(attempt);
        // No scheduler result will arrive now. Fill missing predecessors before
        // replaying each retry, so its events cannot be queued a second time.
        const queues = [...pending].sort((a, b) => a[1][0].retry - b[1][0].retry);
        pending.clear();
        for (const [id, events] of queues) {
          const {testId, retry} = events[0];
          const test = report.test(testId);
          if (!test) continue;
          if (!attempts.has(id)) attempts.set(id, report.beginAttempt(test, {retry:retry - 1, workerIndex:-1, parallelIndex:-1}));
          interrupt(attempts.get(id));
          events.forEach(onEvent);
          const current = attempts.get(key(testId, retry));
          if (current) interrupt(current);
        }
      }
      return report.end(status);
    },
  };
}
