// Playwright v2 event archives for trusted local projects. No runner,
// reporter code, or filesystem path from an input archive is executed.
import { testId as projectTestId } from './project-results.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, extname, posix, relative, resolve, sep, win32 } from 'node:path';
import { pipeline } from 'node:stream/promises';

// The installed CLI declares playwright-core. In a source checkout it
// lives under bench. Only its ZIP codecs are used, never a test runner.
const require = createRequire(new URL('../bench/package.json', import.meta.url));
const codecs = () => require('playwright-core/lib/utilsBundle');
const digest = value => createHash('sha1').update(value).digest('hex');

export function* cases(report) {
  function* visit(suite, parents) {
    for (const spec of suite.specs)
      for (const test of spec.tests) yield {suite, parents, spec, test};
    for (const child of suite.suites ?? []) yield* visit(child, [...parents, child.title]);
  }
  for (const suite of report.suites) yield* visit(suite, []);
}

export async function writeBlob(file, report, local, run) {
  // Shards write equal attachment paths. A salt keeps their entries apart.
  const salt = randomUUID();
  const zip = new (codecs().yazl.ZipFile)();
  const messages = [], resources = new Set(), ids = new Map();
  const emit = (method, params) => messages.push(JSON.stringify({method, params}));
  const {rootDir, workers, projects, metadata = {}, globalTimeout = 0, maxFailures = 0,
    failOnFlakyTests, forbidOnly, version} = report.config;
  const tags = run?.tags ? [run.tags].flat() : (report.config.tags ?? []);
  emit('onBlobReportMetadata', {version:2, userAgent:'Bloodwright', pathSeparator:sep, shard:run?.shard ?? undefined});
  // Merging adds up the workers which really ran, not the configured limit.
  emit('onConfigure', {config:{rootDir, workers:run?.workers || workers, metadata, tags, globalTimeout, maxFailures,
    ...(failOnFlakyTests !== undefined && {failOnFlakyTests}),
    ...(forbidOnly !== undefined && {forbidOnly}),
    ...(version !== undefined && {version})}});
  for (const project of projects) {
    function suiteJSON(suite, parents) {
      const entries = [];
      for (const spec of suite.specs) {
        let repeatEachIndex = 0;
        for (const test of spec.tests) {
          if (test.projectId !== project.id) continue;
          const testId = test.id ?? projectTestId(project, resolve(project.testDir, spec.file), [...parents, spec.title], repeatEachIndex);
          ids.set(test, testId);
          entries.push({testId, title:spec.title, location:{file:spec.file, line:spec.line, column:spec.column},
            parallel:spec.parallel, tags:spec.tags.map(tag => '@' + tag), retries:project.retries, repeatEachIndex:repeatEachIndex++,
            annotations:test.annotations});
        }
      }
      for (const child of suite.suites ?? []) {
        const value = suiteJSON(child, [...parents, child.title]);
        if (value.entries.length) entries.push(value);
      }
      return {title:suite.title, location:{file:suite.file, line:suite.line, column:suite.column}, entries};
    }
    const suites = report.suites.map(s => suiteJSON(s, [])).filter(s => s.entries.length);
    if (!suites.length) continue;
    const {webServer: _webServer, ...projectFields} = project;
    emit('onProject', {project:{...projectFields, suites, testDir:relative(rootDir, project.testDir),
      outputDir:relative(rootDir, project.outputDir), snapshotDir:'', use:{}, grep:[], grepInvert:[], testMatch:[], testIgnore:[]}});
  }
  emit('onBegin');
  for (const {test} of cases(report)) {
    const testId = ids.get(test);
    if (!testId) throw Error('Missing blob project for ' + test.projectId);
    for (const result of test.results) {
      // Only a scheduler-confirmed serial block produces a skipped event.
      // No callback was executed on that retry.
      for (const {retry} of result.blockedRetries ?? []) {
        const id = randomUUID();
        emit('onTestBegin', {testId, result:{id, retry, workerIndex:-1, parallelIndex:-1,
          startTime:Date.parse(result.startTime ?? report.stats.startTime)}});
        emit('onTestEnd', {test:{testId, expectedStatus:test.expectedStatus, annotations:test.annotations,
          timeout:projects.find(p => p.id === test.projectId).timeout}, result:{id, status:'skipped', duration:0, errors:[]}});
      }
      const {workerIndex, parallelIndex, retry, status, duration, errors} = result;
      const startTime = Date.parse(result.startTime ?? report.stats.startTime);
      const id = randomUUID();
      const key = {testId, resultId:id};
      emit('onTestBegin', {testId, result:{id, retry, workerIndex, parallelIndex, startTime}});
      const position = {stdout:0, stderr:0};
      function streams(until) {
        for (const type of ['stdout','stderr']) {
          const limit = until?.[type] ?? result[type].length;
          while (position[type] < limit) {
            const chunk = result[type][position[type]++];
            emit('onStdIO', {...key, type, data:chunk.text ?? chunk.buffer, isBase64:chunk.buffer !== undefined});
          }
        }
      }
      function steps(items, parentStepId) {
        for (const step of items ?? []) {
          const id = randomUUID();
          if (step.begin) streams(step.begin);
          emit('onStepBegin', {...key, step:{id, parentStepId, title:step.title, category:step.category ?? 'test.step',
            startTime:step.startTime ? Date.parse(step.startTime) : startTime, location:step.location,
            ...(step.subtitle !== undefined && {subtitle:step.subtitle}),
            ...(step.params !== undefined && {params:step.params})}});
          steps(step.steps, id);
          if (step.end) streams(step.end);
          emit('onStepEnd', {...key, step:{id, duration:step.duration, error:step.error, annotations:step.annotations ?? [], attachments:step.attachmentIndices}});
        }
      }
      steps(result.steps);
      streams();
      if (result.attachments?.length) {
        const attachments = result.attachments.map(({body, path, ...data}) => {
          if (!path) return {...data, base64:body};
          const source = local(path);
          const resource = 'resources/' + digest(source + salt) + extname(source);
          if (!resources.has(resource) && statSync(source, {throwIfNoEntry:false})?.isFile()) {
            zip.addBuffer(readFileSync(source), resource);
            resources.add(resource);
          }
          return {...data, path:resource};
        });
        emit('onAttach', {...key, attachments});
      }
      emit('onTestEnd', {test:{testId, expectedStatus:test.expectedStatus, annotations:test.annotations,
        timeout:projects.find(p => p.id === test.projectId).timeout}, result:{id, status, duration, errors, unexpected:result.unexpected, annotations:result.annotations}});
    }
  }
  for (const {worker, ...error} of report.errors)
    emit('onError', {error, workerInfo:worker && {workerIndex:worker.workerIndex, parallelIndex:worker.parallelIndex, projectId:worker.project.id, projectName:worker.project.name}});
  emit('onEnd', {result:{startTime:Date.parse(report.stats.startTime), duration:report.stats.duration,
    status:run?.status ?? report.runStatus ?? (report.stats.unexpected || report.errors.length ? 'failed' : 'passed')}});
  zip.addBuffer(Buffer.from(messages.join('\n') + '\n'), 'report.jsonl');
  mkdirSync(dirname(file), {recursive:true});
  const done = pipeline(zip.outputStream, createWriteStream(file));
  zip.end();
  await done;
}

async function archive(file) {
  const zip = await new Promise((ok, fail) => codecs().yauzl.open(file, {lazyEntries:true},
    (error, value) => error ? fail(error) : ok(value)));
  const entries = new Map();
  let total = 0;
  try {
    await new Promise((ok, fail) => {
      zip.once('error', fail);
      zip.once('end', ok);
      zip.on('entry', entry => {
        const name = entry.fileName;
        total += entry.uncompressedSize;
        if (entries.has(name) || total > 64 * 1024 * 1024 ||
            (name !== 'report.jsonl' && !/^resources\/[\w.-]+$/.test(name)))
          return fail(Error('Invalid or oversized blob entry: ' + name));
        zip.openReadStream(entry, (err, stream) => {
          if (err) return fail(err);
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.once('error', fail);
          stream.once('end', () => { entries.set(name, Buffer.concat(chunks)); zip.readEntry(); });
        });
      });
      zip.readEntry();
    });
  } finally { zip.close(); }
  if (!entries.has('report.jsonl')) throw Error('Missing report.jsonl');
  return entries;
}

function joinWithSeparator(separator, base, rel) {
  const pkg = separator === '\\' ? win32 : posix;
  return pkg.normalize(pkg.join(base, rel));
}

function relocatePath(value, foreignSep, sourceRoot, targetRoot) {
  if (typeof value !== 'string') return value;
  const converted = foreignSep ? value.replaceAll(foreignSep, sep) : value;
  if (!targetRoot || !sourceRoot) return converted;
  const rel = relative(sourceRoot, converted);
  if (rel === '') return targetRoot;
  if (rel.startsWith('..') || rel.startsWith(sep)) return converted;
  return resolve(targetRoot, rel);
}

function patchAnnotations(annotations, foreignSep, sourceRoot, targetRoot) {
  if (!annotations?.length) return annotations;
  return annotations.map(annotation => annotation?.location?.file
    ? {...annotation, location:{...annotation.location, file:relocatePath(annotation.location.file, foreignSep, sourceRoot, targetRoot)}}
    : annotation);
}

function patchError(error, foreignSep, sourceRoot, targetRoot) {
  if (!error) return error;
  const location = error.location?.file
    ? {...error.location, file:relocatePath(error.location.file, foreignSep, sourceRoot, targetRoot)}
    : error.location;
  const cause = error.cause ? patchError(error.cause, foreignSep, sourceRoot, targetRoot) : error.cause;
  return {...error, ...(location !== undefined && {location}), ...(cause !== undefined && {cause})};
}

// A "rootDir" option relocates reports recorded under different folders.
export async function mergeBlobs(files, outputDir, {rootDir:override, onStatus, reportConfig} = {}) {
  if (!files.length) throw Error('No blob reports');
  const status = message => onStatus?.(message);
  const machines = [], projects = [], usedProjectIds = new Set(), suites = [], errors = [], seen = new Set();
  const stats = {expected:0, unexpected:0, flaky:0, skipped:0};
  const streams = {stdout:[], stderr:[]};
  let runStatus = 'passed';
  const severity = ['passed', 'interrupted', 'timedout', 'failed'];
  let start = Infinity, end = -Infinity, attemptOrder = 0, workers = 0, workerIndexes = 0, rootDir, mergedConfig, primaryPathSep;
  for (const file of files) {
    status('extracting: ' + (outputDir ? relative(dirname(outputDir), file) : basename(file)));
    const entries = await archive(file);
    const events = entries.get('report.jsonl').toString().trimEnd().split('\n').map(line => JSON.parse(line));
    const [meta, config] = events;
    if (meta.method === 'onBlobReportMetadata' && meta.params.version > 2)
      throw Error('Blob report ' + basename(file) + ' was created with a newer version of Playwright.');
    if (meta.method !== 'onBlobReportMetadata' || meta.params.version !== 2 ||
        config?.method !== 'onConfigure' || events.at(-1)?.method !== 'onEnd')
      throw Error('Incomplete or unsupported blob report');
    const settings = config.params.config;
    rootDir ??= override ?? settings.rootDir;
    if (!override && rootDir !== settings.rootDir)
      throw Error('Blob reports being merged were recorded with different test directories. ' +
        'Specify a merge config file with "-c" and set "testDir" in it.');
    const prevMeta = mergedConfig?.metadata ?? {};
    const nextMeta = settings.metadata ?? {};
    mergedConfig = {
      ...(mergedConfig ?? {}),
      ...settings,
      metadata: {
        ...prevMeta,
        ...nextMeta,
        ...((prevMeta.actualWorkers || nextMeta.actualWorkers) && {
          actualWorkers: (prevMeta.actualWorkers || 0) + (nextMeta.actualWorkers || 0),
        }),
      },
      shard: null,
      rootDir,
      webServer: null,
    };
    workers += settings.workers;
    const tests = new Map(), active = new Map(), steps = new Map(), local = new Set();
    // Each report numbers its workers from zero.
    const firstWorker = workerIndexes;
    const metaSep = meta.params.pathSeparator;
    primaryPathSep ??= override ? sep : (metaSep ?? sep);
    // A relocated report uses this platform's separators. Without --config,
    // preserve the report's original separator instead of resolving against POSIX cwd.
    const foreign = override && metaSep && metaSep !== sep ? metaSep : undefined;
    const preserveForeign = !override && metaSep && metaSep !== sep;
    const native = path => foreign && typeof path === 'string' ? path.replaceAll(foreign, sep) : path;
    const sourceRoot = override ? native(settings.rootDir) : undefined;
    const resolveDir = (base, rel) => preserveForeign ? joinWithSeparator(metaSep, base, rel) : resolve(base, native(rel));
    const fixFile = path => relocatePath(path, foreign, sourceRoot, override);
    const errorPrefix = meta.params.name ? '(' + meta.params.name + ') ' :
      settings.tags?.length ? '(' + settings.tags.join(' ') + ') ' : '';
    function materializeAttachments(list, result) {
      for (const {base64, path, ...data} of list) {
        const resource = path && entries.get(path);
        if (resource && outputDir) {
          if (!/^resources\/[a-f0-9]{40}(?:\.[\w-]+)?$/.test(path)) throw Error('Invalid attachment path');
          const target = resolve(outputDir, path);
          mkdirSync(dirname(target), {recursive:true});
          // Reports may share an entry. Never replace different content.
          try { writeFileSync(target, resource, {flag:'wx'}); }
          catch (error) {
            if (error.code !== 'EEXIST' || !readFileSync(target).equals(resource)) throw error;
          }
          result.attachments.push({...data, path:target});
        } else {
          // Keep archived resources in memory in the public CLI. Never
          // treat an archived path as a path on the caller's machine.
          result.attachments.push({...data, body:resource ? resource.toString('base64') : base64});
        }
      }
    }
    function collect(nodes, parent, project) {
      for (const entry of nodes) {
        const {line, column} = entry.location;
        const file = native(entry.location.file);
        if (entry.entries) {
          const list = parent?.suites ?? suites;
          const title = native(entry.title);
          let suite = list.find(s => s.title === title && s.file === file && s.line === line && s.column === column);
          if (!suite) list.push(suite = {title, file, line, column, specs:[], suites:[]});
          collect(entry.entries, suite, project);
        } else {
          if (!entry.testId || local.has(entry.testId)) throw Error('Duplicate or missing blob test id');
          local.add(entry.testId);
          // Shards repeat setup projects, and runs may share a name. Like
          // Playwright, give a later report's equal test its own id.
          let id = entry.testId;
          for (let n = 1; seen.has(id); ++n) id = entry.testId + '-' + n;
          seen.add(id);
          let spec = parent.specs.find(s => s.title === entry.title && s.line === line && s.column === column);
          if (!spec) parent.specs.push(spec = {id, title:entry.title, file, line, column,
            parallel:entry.parallel, tags:entry.tags.map(tag => tag.replace(/^@/, '')), tests:[], ok:true});
          const test = {id, tags:entry.tags, timeout:project.timeout, projectId:project.id, projectName:project.name,
            repeatEachIndex:entry.repeatEachIndex,
            annotations:patchAnnotations(entry.annotations, foreign, sourceRoot, override), results:[]};
          spec.tests.push(test);
          tests.set(entry.testId, test);
        }
      }
    }
    let begun = false;
    const own = new Map();
    for (const {method, params:p} of events.slice(2, -1)) {
      if (method === 'onProject' && !begun) {
        const {suites, webServer: _webServer, ...project} = p.project;
        const baseId = project.id ?? project.name;
        let id = baseId;
        for (let n = 1; usedProjectIds.has(id); ++n) id = baseId + '-' + n;
        usedProjectIds.add(id);
        project.id = id;
        project.testDir = resolveDir(rootDir, project.testDir);
        project.outputDir = resolveDir(rootDir, project.outputDir);
        if (project.snapshotDir) project.snapshotDir = resolveDir(rootDir, project.snapshotDir);
        project.webServer = [];
        projects.push(project);
        own.set(baseId, project);
        collect(suites, null, project);
      } else if (method === 'onBegin' && !begun) begun = true;
      else if (method === 'onError') {
        const err = patchError(p.error, foreign, sourceRoot, override);
        // IDs in the archive precede any suffix added to avoid a collision across shards.
        const project = p.workerInfo && (p.workerInfo.projectId !== undefined
          ? own.get(p.workerInfo.projectId)
          : [...own.values()].find(project => project.name === p.workerInfo.projectName));
        const workerIndex = p.workerInfo?.workerIndex >= 0 ? p.workerInfo.workerIndex + firstWorker : p.workerInfo?.workerIndex;
        if (workerIndex >= 0) workerIndexes = Math.max(workerIndexes, workerIndex + 1);
        const worker = project && {worker:{workerIndex, parallelIndex:p.workerInfo.parallelIndex, project}};
        errors.push(errorPrefix ? {
          ...err, ...worker,
          ...(err.message !== undefined && {message:errorPrefix + err.message}),
          ...(err.stack !== undefined && {stack:errorPrefix + err.stack}),
        } : {...err, ...worker});
      } else if (method === 'onStdIO' && !p.testId && !p.resultId && ['stdout','stderr'].includes(p.type)) {
        streams[p.type].push(p.isBase64 ? {buffer:p.data} : {text:p.data});
      } else if (method === 'onTestBegin' && begun) {
        const {id, startTime, ...rest} = p.result;
        const test = tests.get(p.testId);
        if (!test || active.has(id) || rest.retry !== test.results.length) throw Error('Invalid blob attempt');
        if (rest.workerIndex >= 0) {
          rest.workerIndex += firstWorker;
          workerIndexes = Math.max(workerIndexes, rest.workerIndex + 1);
        }
        const result = {...rest, order:attemptOrder++, startTime:new Date(startTime).toISOString(), attachments:[], stdout:[], stderr:[]};
        test.results.push(result);
        active.set(id, {test, result});
      } else {
        const end = method === 'onTestEnd';
        const id = end ? p.result.id : p.resultId;
        const attempt = active.get(id);
        if (!attempt || attempt.test !== tests.get(end ? p.test.testId : p.testId))
          throw Error('Unmatched blob event: ' + method);
        const {test, result} = attempt;
        if (end) {
          const {status, duration, errors, attachments} = p.result;
          if (!['passed','failed','skipped','timedOut','interrupted'].includes(status)) throw Error('Invalid blob status');
          const patchedErrors = (errors ?? []).map(error => patchError(error, foreign, sourceRoot, override));
          const annotations = patchAnnotations(p.result.annotations ?? p.test.annotations ?? test.annotations, foreign, sourceRoot, override);
          if (attachments?.length) materializeAttachments(attachments, result);
          if (p.result.unexpected) result.unexpected = true;
          Object.assign(result, {status, duration, errors:patchedErrors, error:patchedErrors[0], annotations});
          Object.assign(test, {expectedStatus:p.test.expectedStatus, annotations});
          active.delete(id);
        } else if (method === 'onStdIO' && ['stdout','stderr'].includes(p.type)) {
          result[p.type].push(p.isBase64 ? {buffer:p.data} : {text:p.data});
        } else if (method === 'onAttach') {
          materializeAttachments(p.attachments, result);
        } else if (method === 'onStepBegin') {
          const {id, title, parentStepId, category, subtitle, params} = p.step;
          const owner = parentStepId ? steps.get(parentStepId) : result;
          if (!owner || steps.has(id)) throw Error('Invalid blob step');
          const location = p.step.location?.file
            ? {...p.step.location, file:fixFile(p.step.location.file)}
            : p.step.location;
          const step = {title, category, location,
            ...(subtitle !== undefined && {subtitle}),
            ...(params !== undefined && {params}),
            startTime:new Date(p.step.startTime).toISOString(), begin:{stdout:result.stdout.length, stderr:result.stderr.length}};
          (owner.steps ??= []).push(step);
          steps.set(id, step);
        } else if (method === 'onStepEnd') {
          const {id, duration, error, annotations} = p.step;
          Object.assign(steps.get(id), {duration, error:patchError(error, foreign, sourceRoot, override),
            attachmentIndices:p.step.attachments,
            annotations:patchAnnotations(annotations, foreign, sourceRoot, override),
            end:{stdout:result.stdout.length, stderr:result.stderr.length}});
          steps.delete(id);
        } else throw Error('Unsupported blob event: ' + method);
      }
    }
    if (!begun || active.size || steps.size) throw Error('Incomplete blob events');
    const run = events.at(-1).params.result;
    if (severity.indexOf(run.status) > severity.indexOf(runStatus)) runStatus = run.status;
    machines.push({startTime:run.startTime, duration:run.duration, tag:settings.tags ?? [],
      shardIndex:meta.params.shard?.current ?? settings.shard?.current});
    start = Math.min(start, run.startTime);
    // Shards may run one after another. Report the whole span.
    end = Math.max(end, run.startTime + run.duration);
  }
  status('merging events');
  const report = {
    config:{
      ...mergedConfig,
      ...reportConfig,
      rootDir,
      workers,
      projects,
      webServer: null,
      ...(primaryPathSep && {pathSeparator: primaryPathSep}),
    },
    suites, errors, machines, runStatus, ...streams,
    stats:{...stats, startTime:new Date(start).toISOString(), duration:end - start},
  };
  for (const {spec, test} of cases(report)) {
    if (test.results.some(r => r.status === 'interrupted')) {
      test.status = 'unexpected';
      spec.ok = false;
      ++report.stats.unexpected;
      continue;
    }
    const attempts = test.results.filter(r => r.status !== 'skipped' && r.status !== 'interrupted');
    const matches = attempts.filter(r => !r.unexpected && r.status === test.expectedStatus).length;
    test.status = !attempts.length ? 'skipped' : !matches ? 'unexpected' : matches === attempts.length ? 'expected' : 'flaky';
    if (test.status === 'unexpected') spec.ok = false;
    ++report.stats[test.status];
  }
  status('building final report');
  status('finished building report');
  return report;
}
