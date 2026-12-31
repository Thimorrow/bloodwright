// The suites, tests and results which reporters observe, and their JSON form.
import { readFileSync, realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { codeFrame } from './diagnostics.mjs';
import { errorStack, formatError, noColors } from './report-terminal.mjs';

export function makeSuite(type, title, parent, location, project) {
  const entries = [];
  const suite = {
    type, title, parent, location, suites:[], tests:[], entries:() => entries.slice(), project:() => project,
    titlePath:() => [...parent?.titlePath() ?? [], ...title || type !== 'describe' ? [title] : []],
    allTests:() => entries.flatMap(entry => entry.type === 'test' ? [entry] : entry.allTests()),
  };
  // Enumerable internals would show up in assertions on reporter objects.
  Object.defineProperty(suite, '_entries', {value:entries});
  parent?._entries.push(suite);
  parent?.suites.push(suite);
  return suite;
}

export function makeTest(parent, data) {
  const test = {type:'test', results:[], annotations:[], tags:[], expectedStatus:'passed', ...data, parent,
    titlePath:() => [...parent.titlePath(), test.title], outcome:() => outcome(test), ok:() => outcome(test) !== 'unexpected'};
  parent._entries.push(test);
  parent.tests.push(test);
  return test;
}

function outcome({results, expectedStatus}) {
  let skipped = 0, expected = 0, unexpected = 0;
  for (const {status, unexpected:forced} of results) {
    if (status === 'interrupted') continue;
    if (status === 'skipped') skipped += expectedStatus === 'skipped';
    else if (!forced && status === expectedStatus) ++expected;
    else ++unexpected;
  }
  if (!expected && !unexpected) return 'skipped';
  return !unexpected ? 'expected' : expected || skipped ? 'flaky' : 'unexpected';
}

export function declaredStatus(annotations) {
  const has = (...types) => annotations.some(({type}) => types.includes(type));
  return has('skip','fixme') ? 'skipped' : has('fail') ? 'failed' : 'passed';
}

// Reporters show the source at the innermost frame of the user, as it is on disk.
export function describeError(error, rootDir, file) {
  if (typeof error === 'string') error = {message:errorStack(error).message, stack:error};
  const location = error.location ?? (error.stack && errorStack(error.stack).location);
  if (!location) return error;
  const result = {...error, location};
  try {
    const frame = codeFrame(readFileSync(location.file, 'utf8'), {column:0, ...location});
    const same = file && [file, realpathSync(file)].includes(location.file);
    if (frame) result.snippet = (same ? '' : '   at ' + relative(rootDir, location.file) + ':' + location.line + '\n\n') + frame;
  } catch { /* Generated code has no readable source. */ }
  return result;
}

const chunk = value => typeof value === 'string' ? {text:value} : {buffer:value.toString('base64')};
const time = date => date instanceof Date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;

function stepData(step, attachments) {
  const {title, subtitle, params, category, location, duration, error, annotations} = step;
  return {title, subtitle, params, category, location, duration, error, annotations, startTime:time(step.startTime),
    attachmentIndices:step.attachments.length ? step.attachments.map(item => attachments.indexOf(item)) : undefined,
    begin:step._begin, end:step._end, steps:step.steps.map(child => stepData(child, attachments))};
}

function testData(test, project) {
  return {id:test.id, repeatEachIndex:test.repeatEachIndex, projectName:project.name, projectId:project.id, timeout:test.timeout,
    annotations:test.annotations, expectedStatus:test.expectedStatus, status:test.outcome(), tags:test.tags, retries:test.retries,
    results:test.results.map(result => ({...result, startTime:time(result.startTime),
      stdout:result.stdout.map(chunk), stderr:result.stderr.map(chunk),
      steps:result.steps.length ? result.steps.map(step => stepData(step, result.attachments)) : undefined,
      attachments:result.attachments.map(item => ({...item, body:item.body?.toString('base64')}))}))};
}

// One entry per declaration. Projects and repeats are its tests.
export function reportData(config, root, errors, startTime, duration) {
  const suites = [], stats = {expected:0, skipped:0, unexpected:0, flaky:0};
  const site = ({file, line, column}) => ({file:relative(config.rootDir, file).split(sep).join('/'), line, column});
  const same = (a, b) => a.title === b.title && a.line === b.line && a.column === b.column && a.file === b.file;
  function collect(from, to, project) {
    for (const entry of from.entries()) {
      const place = {title:entry.title, ...site(entry.location)};
      if (entry.type === 'test') {
        let spec = to.specs.find(item => same(item, place));
        if (!spec) to.specs.push(spec = {...place, id:entry.id, ok:true, parallel:entry._parallel,
          tags:entry.tags.map(tag => tag.replace(/^@/, '')), tests:[]});
        spec.ok &&= entry.ok();
        spec.tests.push(testData(entry, project));
        ++stats[entry.outcome()];
      } else {
        const list = to.suites ??= [];
        // Projects with different test folders name the same file differently.
        let child = list.find(item => entry.type === 'file' ? item.file === place.file : same(item, place));
        if (!child) list.push(child = {...place, specs:[]});
        collect(entry, child, project);
      }
    }
  }
  const files = {specs:[], suites};
  for (const project of root.suites) collect(project, files, project.project());
  // Never serialize the entire config. It can contain credentials and webServer.env.
  const {configFile, rootDir, workers, maxFailures, globalTimeout, metadata, tags, shard, version, fullyParallel, forbidOnly,
    failOnFlakyTests, preserveOutput, quiet, reportSlowTests, updateSnapshots, argv} = config;
  return {
    config:{configFile, rootDir, forbidOnly, fullyParallel, globalTimeout, maxFailures, metadata, preserveOutput, quiet, reportSlowTests,
      shard, tags, updateSnapshots, version, workers, failOnFlakyTests, argv,
      projects:config.projects.map(({id, name, testDir, outputDir, repeatEach, timeout, retries, metadata, testIgnore, testMatch}) =>
        ({id, name, testDir, outputDir, repeatEach, timeout, retries, metadata, testIgnore, testMatch}))},
    suites, errors, stats:{startTime:startTime.toISOString(), duration, ...stats},
  };
}

// The public JSON format lists the steps of the test only.
export function jsonView(data) {
  const screen = {colors:noColors};
  const steps = list => {
    const own = (list ?? []).filter(step => (step.category ?? 'test.step') === 'test.step');
    return own.length ? own.map(({title, subtitle, duration, error, steps:children}) =>
      ({title, subtitle, duration, error, steps:steps(children)})) : undefined;
  };
  const suite = ({title, file, line, column, specs, suites}) => ({title, file, line, column,
    specs:specs.map(({title, ok, tags, tests, id, file, line, column}) => ({title, ok, tags, id, file, line, column,
      tests:tests.map(({timeout, annotations, expectedStatus, projectId, projectName, results, status}) => ({timeout, annotations,
        expectedStatus, projectId, projectName, status, results:results.map(result => ({
          workerIndex:result.workerIndex, parallelIndex:result.parallelIndex, status:result.status, duration:result.duration,
          error:result.error, errors:result.errors.map(error => formatError(screen, error)),
          stdout:result.stdout, stderr:result.stderr, retry:result.retry, steps:steps(result.steps), startTime:result.startTime,
          annotations:result.annotations ?? [], attachments:result.attachments,
          ...(result.error?.stack && {errorLocation:errorStack(result.error.stack).location}),
        }))})),
    })),
    suites:suites?.length ? suites.map(suite) : undefined});
  const {config, suites, errors, stats} = data;
  return {config, suites:suites.map(suite), errors:errors.map(({worker, ...error}) => error), stats};
}

// Rebuild the observable tree of a merged report.
export function modelFromData(data) {
  const root = makeSuite('root', ''), timeline = [];
  for (const project of data.config.projects) {
    const parent = makeSuite('project', project.name, undefined, undefined, project);
    const place = suite => ({file:resolve(data.config.rootDir, suite.file), line:suite.line, column:suite.column});
    function visit(source, parent) {
      for (const spec of source.specs) for (const item of spec.tests) {
        if (item.projectId !== project.id) continue;
        const {results, annotations, expectedStatus, timeout, repeatEachIndex, id} = item;
        const test = makeTest(parent, {title:spec.title, location:place(spec), id:id ?? spec.id, annotations, expectedStatus, timeout,
          tags:item.tags ?? spec.tags.map(tag => '@' + tag), retries:item.retries ?? project.retries, repeatEachIndex});
        for (const result of results) timeline.push({test, result});
      }
      for (const child of source.suites ?? []) {
        const suite = makeSuite('describe', child.title, undefined, place(child), project);
        visit(child, suite);
        attach(suite, parent);
      }
    }
    function attach(suite, parent) {
      if (!suite.allTests().length) return;
      suite.parent = parent;
      suite.titlePath = () => [...parent.titlePath(), suite.title];
      parent._entries.push(suite);
      parent.suites.push(suite);
    }
    for (const file of data.suites) {
      const suite = makeSuite('file', file.title, undefined, place(file), project);
      visit(file, suite);
      attach(suite, parent);
    }
    attach(parent, root);
  }
  timeline.sort((a, b) => (a.result.order ?? 0) - (b.result.order ?? 0));
  return {root, timeline};
}
