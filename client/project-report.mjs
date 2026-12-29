import { followAttempts } from './report-live.mjs';
import { failureOutput, failureReport, flag, htmlArchive, onlyFailures } from './report-filter.mjs';
import { perfettoPath, writePerfetto } from './report-perfetto.mjs';
import { junit } from './report-junit.mjs';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { htmlReport, junitReport } from './project-output.mjs';

const builtins = new Set(['blob','perfetto','list','line','dot','json','null','junit','html','github','failures']);
const stream = text => text ? [{text}] : [];
const location = (spec, site = spec.location) => ({file:spec.path, line:site?.line ?? 0, column:site?.column ?? 0});
const projectFor = (config, spec) => config.projects.find(p => p.id === spec.projectId);
const key = spec => JSON.stringify([spec.projectId, spec.browser, spec.path, spec.title, spec.repeat ?? 0]);

function resultFor(attempt) {
  const {retry, duration, workerIndex, parallelIndex, startTime, annotations = [], attachments = [], steps} = attempt;
  const status = ({expectedFailure:'failed', unexpectedPass:'passed'})[attempt.status] ?? attempt.status;
  const errors = attempt.errors?.length ? attempt.errors : attempt.error ? [{message:attempt.stderr || attempt.error}] : [];
  return {workerIndex, parallelIndex, retry, duration, startTime, status, annotations, attachments,
    error:errors[0], errors, stdout:stream(attempt.stdout), stderr:stream(attempt.stderr),
    steps:steps?.length ? steps : undefined};
}

function testResult(spec, project) {
  const last = spec.attempts?.at(-1);
  return {id:spec.id, repeatEachIndex:spec.repeat ?? 0, projectName:project.name, projectId:project.id, timeout:last?.timeout ?? project.timeout,
    annotations:last?.annotations ?? spec.definition?.annotations ?? [],
    expectedStatus:last?.expectedStatus ?? 'passed', status:spec.outcome ?? 'skipped',
    results:(spec.attempts ?? []).map(resultFor)};
}

// Merge runs of the same declaration across repeats and browser projects.
export function jsonReport(config, report, start) {
  const suites = [];
  for (const spec of report.specs) {
    const file = relative(config.rootDir, spec.path);
    let suite = suites.find(item => item.file === file);
    if (!suite) {
      suite = {file, title:file, line:0, column:0, specs:[]};
      suites.push(suite);
    }
    for (const group of spec.definition?.groups ?? []) {
      const children = suite.suites ??= [];
      suite = children.find(item => item.title === group.title && item.line === group.location?.line);
      if (!suite) {
        suite = {...location(spec, group.location), file, title:group.title, specs:[]};
        children.push(suite);
      }
    }
    const title = spec.definition?.title ?? spec.title;
    let item = suite.specs.find(item => item.title === title && item.line === spec.location?.line);
    if (!item) {
      item = {...location(spec), file, title, id:spec.id, ok:true, tags:(spec.tags ?? []).map(t => t.replace(/^@/,'')), tests:[]};
      suite.specs.push(item);
    }
    if (spec.outcome === 'unexpected' || spec.error) item.ok = false;
    item.tests.push(testResult(spec, projectFor(config, spec)));
  }
  // Discovery can fail before any attempt exists to carry the reason.
  const errors = [...report.errors ?? [], ...report.specs
    .filter(spec => spec.error && !spec.attempts?.some(attempt => attempt.error || attempt.errors?.length))
    .map(spec => ({message:spec.error, location:location(spec)}))];
  // Never serialize the entire config. It can contain credentials and webServer.env.
  return {
    config:{configFile:config.configFile, rootDir:config.rootDir, workers:config.workers,
      maxFailures:config.maxFailures, globalTimeout:config.globalTimeout,
      projects:config.projects.map(({id,name,testDir,outputDir,repeatEach,timeout,retries,metadata}) =>
        ({id,name,testDir,outputDir,repeatEach,timeout,retries,metadata}))},
    suites, errors,
    stats:{startTime:start.toISOString(), duration:Date.now()-start.getTime(), expected:0, skipped:0,
      unexpected:0, flaky:0, ...report.stats},
  };
}

function suite(type, title, parent, site, project) {
  const entries = [];
  const node = {
    type, title, parent, location:site, suites:[], tests:[], entries:() => entries.slice(),
    project:() => project, titlePath:() => [...(parent?.titlePath() ?? []), title],
    allTests:() => entries.flatMap(e => e.type === 'test' ? [e] : e.allTests()),
    add(item) { entries.push(item); (item.type === 'test' ? node.tests : node.suites).push(item); },
  };
  parent?.add(node);
  return node;
}

function tree(config, specs) {
  const root = suite('root','');
  const tests = new Map();
  for (const spec of specs) {
    const project = projectFor(config, spec);
    let parent = root.suites.find(s => s.project() === project) ?? suite('project',project.name,root,undefined,project);
    const file = relative(project.testDir, spec.path);
    parent = parent.suites.find(s => s.location.file === spec.path) ??
      suite('file',file,parent,{file:spec.path,line:0,column:0},project);
    for (const group of spec.definition?.groups ?? [])
      parent = parent.suites.find(s => s.title === group.title && s.location.line === group.location?.line) ??
        suite('describe',group.title,parent,location(spec, group.location),project);
    const test = {
      type:'test', title:spec.definition?.title ?? spec.title, parent, location:location(spec), id:spec.id,
      tags:spec.tags ?? [], results:[], annotations:spec.definition?.annotations ?? [], repeatEachIndex:spec.repeat ?? 0,
      retries:project.retries, timeout:project.timeout, expectedStatus:'passed',
      titlePath:() => [...parent.titlePath(), test.title], outcome:() => test._outcome ?? 'skipped',
      ok:() => test.outcome() !== 'unexpected',
    };
    parent.add(test);
    tests.set(key(spec), test);
  }
  return {root,tests};
}

async function notify(reporters, method, ...args) {
  for (const reporter of reporters) await reporter[method]?.(...args);
}

async function emitSteps(reporters, test, result, steps, parent) {
  for (const source of steps ?? []) {
    const step = {...source, parent, category:'test.step', steps:[], attachments:[], annotations:[],
      startTime:new Date(source.startTime), titlePath:() => [...(parent?.titlePath() ?? []), source.title]};
    (parent ?? result).steps.push(step);
    await notify(reporters,'onStepBegin',test,result,step);
    await emitSteps(reporters,test,result,source.steps,step);
    await notify(reporters,'onStepEnd',test,result,step);
  }
}

async function emitTest(reporters, test, spec) {
  if (!test) throw Error('Test changed since reporter discovery: ' + spec.title);
  for (const attempt of spec.attempts ?? []) {
    const data = resultFor(attempt);
    test.expectedStatus = attempt.expectedStatus ?? 'passed';
    test.annotations = data.annotations;
    test.timeout = attempt.timeout ?? test.timeout;
    const result = {retry:data.retry, workerIndex:data.workerIndex, parallelIndex:data.parallelIndex,
      startTime:data.startTime ? new Date(data.startTime) : undefined, duration:-1, status:'skipped',
      stdout:[], stderr:[], errors:[], attachments:[], steps:[], annotations:[]};
    test.results.push(result);
    await notify(reporters,'onTestBegin',test,result);
    for (const [stream, method] of [['stdout','onStdOut'], ['stderr','onStdErr']]) {
      for (const {text} of data[stream]) {
        result[stream].push(text);
        await notify(reporters,method,text,test,result);
      }
    }
    await emitSteps(reporters,test,result,data.steps);
    Object.assign(result, {duration:data.duration, status:data.status, error:data.error, errors:data.errors,
      annotations:data.annotations, attachments:data.attachments.map(a => ({...a,body:a.body === undefined ? undefined : Buffer.from(a.body,'base64')}))});
    test._outcome = spec.outcome;
    await notify(reporters,'onTestEnd',test,result);
  }
}

function githubEscape(value) {
  return String(value).replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A')
    .replaceAll(':','%3A').replaceAll(',','%2C');
}

function blobPath(dir, options = {}, shard, configuredShard) {
  for (const key of Object.keys(options))
    if (!['outputDir','outputFile','fileName'].includes(key)) throw Error('Unsupported blob reporter option: ' + key);
  const env = process.env;
  if (env.PLAYWRIGHT_BLOB_OUTPUT_FILE) return resolve(env.PLAYWRIGHT_BLOB_OUTPUT_FILE);
  if (options.outputFile) return resolve(dir, options.outputFile);
  const folder = env.PLAYWRIGHT_BLOB_OUTPUT_DIR ? resolve(env.PLAYWRIGHT_BLOB_OUTPUT_DIR) :
    resolve(dir, options.outputDir ?? 'blob-report');
  const [current, total] = shard ? shard.split('/') : [configuredShard?.current, configuredShard?.total];
  const suffix = current ? '-' + String(current).padStart(String(total).length, '0') : '';
  return resolve(folder, env.PLAYWRIGHT_BLOB_OUTPUT_NAME ?? options.fileName ?? ('report' + suffix + '.zip'));
}

// The environment wins over the config, and only its paths start in the working directory.
function outputPath(name, options = {}, dir) {
  const env = key => process.env['PLAYWRIGHT_' + name.toUpperCase() + '_OUTPUT_' + key];
  if (env('FILE')) return resolve(env('FILE'));
  if (options.outputFile) return resolve(dir, options.outputFile);
  const fileName = env('NAME') ?? options.fileName;
  if (fileName) return resolve(env('DIR') ? resolve(env('DIR')) : resolve(dir, options.outputDir ?? '.'), fileName);
}

export async function reporters(setting, config, values) {
  const start = new Date();
  const dir = config.configDir;
  const entries = Array.isArray(setting) ? [...setting] : (setting ?? 'list').split(',').map(name => [name]);
  if (values.list && !entries.some(([name]) => name === 'list')) entries.push(['list']);
  const names = new Set(entries.map(([name]) => name));
  const custom = [];
  for (const [name, options] of entries) {
    if (builtins.has(name)) continue;
    if (name === 'coverage') throw Error('Unsupported built-in reporter: ' + name);
    const path = resolve(dir, name);
    const file = statSync(path, {throwIfNoEntry:false})?.isFile() ? path : createRequire(resolve(dir, 'noop.js')).resolve(name);
    const Reporter = (await import(pathToFileURL(file).href)).default;
    const instance = new Reporter(options ?? {});
    if (instance.version?.() === 'v2') await instance.onConfigure?.(config);
    custom.push(instance);
  }
  let model;
  // The other terminal formats list results as they arrive and explain them once at the end.
  const summary = setting && !values.json && !values.list && !names.has('null') && !names.has('failures');
  const lines = names.has('list') || names.has('line');
  const live = setting && (names.has('failures') || names.has('dot') || lines) && !values.json && !values.list && !values['isolate-tests'];
  const seen = new Set();
  let printed = 0, midline = false, erasable = false;
  function write(text) {
    process.stderr.write(text);
    midline = !text.endsWith('\n');
    erasable = false;
  }
  // One line or character per attempt. Returns whether that replaces the failures report.
  function printAttempt(title, projectId, {status, expectedStatus = 'passed', retry = 0, duration}) {
    const passed = status === expectedStatus;
    if (names.has('dot')) {
      // shortcut: ignores retries set for a single describe block, resolve them per test if the marks matter there
      const again = retry < config.projects.find(project => project.id === projectId).retries;
      write(status === 'skipped' ? '°' : passed ? retry ? '±' : '·' : again ? '×' : status === 'timedOut' ? 'T' : 'F');
    }
    if (lines) {
      const {isTTY, columns} = process.stderr;
      if (midline) write('\n');
      if (retry) title += ' (retry #' + retry + ')';
      ++printed;
      if (names.has('list')) {
        const time = duration < 1000 ? Math.round(duration) + 'ms' : (duration / 1000).toFixed(1) + 's';
        write(status === 'skipped' ? '  -  ' + printed + ' ' + title + '\n' :
          '  ' + (passed ? '✓' : '✘') + '  ' + printed + ' ' + title + ' (' + time + ')\n');
      } else {
        const text = '[' + printed + '] ' + title;
        write(isTTY ? (erasable ? '\x1b[1A\x1b[2K' : '') + text.slice(0, columns) + '\n' : text + '\n');
        erasable = true;
      }
    }
    return !names.has('failures');
  }
  return {
    live,
    reportsErrors:summary || names.has('failures') && !values.json && !values.list,
    follow(file) {
      writeFileSync(file, '', {mode:0o600});
      const options = entries.find(([name]) => name === 'failures')?.[1];
      return followAttempts(file, write, flag(process.env.PLAYWRIGHT_FAILURES_OMIT_TAGS, options?.omitTags), seen,
        printAttempt);
    },
    needsCatalog:custom.length > 0,
    async begin(specs) {
      model = tree(config, specs);
      for (const reporter of custom) {
        if (reporter.version?.() === 'v2') await reporter.onBegin?.(model.root);
        else await reporter.onBegin?.(config, model.root);
      }
    },
    async progress(specs) {
      for (const spec of specs) {
        if (model) await emitTest(custom, model.tests.get(key(spec)), spec);
        if (values.json || (!setting && !values.list)) continue;
        if (values.list) {
          if (names.has('list')) process.stdout.write('[' + (spec.project || spec.browser) + '] ' + spec.path + ' › ' + spec.title + '\n');
          continue;
        }
        const {file, line, column} = location(spec);
        const project = projectFor(config, spec);
        const label = (project.name ? '[' + project.name + '] › ' : '') + relative(project.testDir, file) + ':' + line + ':' + column + ' › ' + spec.title;
        // Attempts that ended without a live event, such as those of a crashed worker or a skipped project.
        for (const attempt of spec.attempts?.length ? spec.attempts : [{status:'skipped'}]) {
          if (seen.has(spec.id + ':' + attempt.retry)) continue;
          if (!values.quiet && !config.quiet && !names.has('null') && !names.has('failures')) {
            if (attempt.stdout) write(attempt.stdout);
            if (attempt.stderr && !attempt.error) write(attempt.stderr);
          }
          printAttempt(label, project.id, {...attempt, status:resultFor(attempt).status});
        }
        if (spec.outcome === 'unexpected' && names.has('github')) {
          const last = spec.attempts.at(-1);
          const message = last?.errors?.[0]?.message ?? last?.stderr ?? last?.error ?? '';
          console.error('::error file=' + githubEscape(spec.path) + ',line=' + (spec.location?.line ?? 1) + '::' + githubEscape(message));
        }
      }
    },
    async finish(report, status) {
      if (names.has('dot') && !values.json) console.error();
      for (const error of report.errors ?? []) await notify(custom, 'onError', error);
      const data = jsonReport(config, report, start);
      if (summary) process.stderr.write(failureOutput(data, {quiet:true, slow:config.reportSlowTests}));
      for (const [name, options] of entries) {
        if (name === 'blob') {
          const { writeBlob } = await import('./project-blob.mjs');
          const file = blobPath(dir, options, values.shard, config.shard);
          await writeBlob(file, data, path => resolve(path));
          continue;
        }
        if (name === 'failures' && !values.json && !values.list) {
          process.stderr.write(failureOutput(data, {live:seen, quiet:values.quiet || config.quiet,
            omitTags:flag(process.env.PLAYWRIGHT_FAILURES_OMIT_TAGS, options?.omitTags), slow:config.reportSlowTests}));
          continue;
        }
        if (name === 'perfetto') {
          writePerfetto(perfettoPath(process.env, dir, options?.outputFile, process.cwd()), data);
          continue;
        }
        if (!['json','junit','html'].includes(name)) continue;
        const filtered = onlyFailures(name, options, process.env, values.list);
        const view = filtered ? failureReport(data) : data;
        if (name === 'html') {
          htmlReport(view, resolve(dir, options?.outputFolder ?? 'playwright-report'), await htmlArchive(view));
          continue;
        }
        const path = outputPath(name, options, dir);
        const text = name === 'json' ? JSON.stringify(view, null, 2) + '\n' :
          filtered ? junit(view,{options:options ?? {},onlyFailures:true,env:{},configDir:dir,
            cwd:process.cwd(),path}, path => path) : junitReport(view, options);
        if (path) {
          mkdirSync(dirname(path), {recursive:true});
          writeFileSync(path, text);
        } else if (!values.json) process.stdout.write(text);
      }
      let override;
      for (const reporter of custom) {
        const result = await reporter.onEnd?.({status:override ?? status, startTime:start, duration:data.stats.duration});
        if (result?.status) {
          if (!['passed','failed','timedout','interrupted'].includes(result.status)) throw Error('Invalid reporter status');
          override = result.status;
        }
      }
      await notify(custom, 'onExit');
      return override;
    },
  };
}
