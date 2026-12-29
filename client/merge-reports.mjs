import { failureOutput, failureReport, flag, htmlArchive, onlyFailures } from './report-filter.mjs';
import { junit } from './report-junit.mjs';
// Merge trusted local v2 reports. Never load a project or run test callbacks
// implicitly. Only an explicit --config loads user code.
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { cases, mergeBlobs } from './project-blob.mjs';
import { htmlReport, junitReport } from './project-output.mjs';
import { isCommonJS } from './module-transform.mjs';
import { hookRequire, loadProjectModule, projectResolver } from './project-resolver.mjs';

const formats = new Set(['list','line','dot','failures','json','junit','html','null']);

async function settings(path) {
  if (!path) return {};
  const resolver = projectResolver();
  const resolveModule = (name, context, next) => {
    if (name === '@playwright/test' || name === 'playwright/test')
      return {url:new URL('./test.js', import.meta.url).href, shortCircuit:true};
    return resolver(name, context, next);
  };
  const hooks = registerHooks({load:loadProjectModule, resolve:resolveModule});
  const unhookRequire = hookRequire(resolveModule);
  try {
    // Node 24 cannot require() an ES module graph that was never imported.
    if (isCommonJS(path)) await import('./test.js');
    const config = (await import(pathToFileURL(path))).default;
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a reporter configuration');
    return config;
  } finally { hooks.deregister(); unhookRequire(); }
}

function terminal(data, format) {
  const tests = [...cases(data)];
  const lines = [];
  if (format === 'dot') {
    const marks = {expected:'·', unexpected:'F', skipped:'°', flaky:'±'};
    lines.push(tests.map(({test}) => marks[test.status]).join(''));
  }
  for (const [index, {test, spec, parents}] of tests.entries()) {
    const prefix = test.projectName ? '[' + test.projectName + '] › ' : '';
    const title = prefix + [spec.file + ':' + spec.line + ':' + spec.column, ...parents, spec.title].join(' › ');
    if (format === 'list') lines.push(test.status + ' ' + title);
    if (format === 'line') lines.push('[' + (index + 1) + '/' + tests.length + '] ' + title);
    if (test.status !== 'unexpected' && test.status !== 'flaky') continue;
    if (format === 'failures' || format === 'dot') lines.push(title);
    for (const result of test.results)
      for (const error of result.errors) lines.push(error.stack ?? error.message ?? error.value);
  }
  for (const error of data.errors) lines.push(error.stack ?? error.message ?? error.value);
  for (const [key,label] of [['unexpected','failed'],['flaky','flaky'],['skipped','skipped'],['expected','passed']])
    if (data.stats[key]) lines.push(data.stats[key] + ' ' + label);
  return lines.join('\n') + '\n';
}

async function main() {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    config:{type:'string',short:'c'}, reporter:{type:'string'}, help:{type:'boolean',short:'h'},
  }});
  if (values.help) {
    console.log('Usage: merge-reports [-c CONFIG] [--reporter NAMES] [DIR]\nReporters: ' + [...formats].join(', '));
    return;
  }
  if (positionals.length > 1) throw Error('Expected one directory containing blob reports');
  const directory = resolve(positionals[0] ?? '.');
  const files = readdirSync(directory,{withFileTypes:true}).filter(entry => entry.isFile() && entry.name.endsWith('.zip'))
    .map(entry => join(directory, entry.name)).sort();
  const config = await settings(values.config);
  const dir = values.config ? dirname(resolve(values.config)) : process.cwd();
  const requested = values.reporter ?? config.reporter ?? 'list';
  const entries = Array.isArray(requested) ? requested : requested.split(',').map(name => [name]);
  const destinations = new Set();
  const targets = entries.map(entry => {
    if (!Array.isArray(entry) || !formats.has(entry[0])) throw Error('Unsupported merge reporter: ' + entry);
    const [format, options = {}] = entry;
    const allowed = format === 'html' ? ['outputFolder','open','onlyFailures'] : format === 'junit' ?
      ['outputFile','includeProjectInTestName','includeRetries','onlyFailures'] : format === 'json' ? ['outputFile','onlyFailures'] : format === 'failures' ? ['omitTags'] : [];
    for (const name of Object.keys(options))
      if (!allowed.includes(name)) throw Error('Unsupported ' + format + ' option: ' + name);
    if (format === 'html' && options.open && options.open !== 'never') throw Error('Only offline HTML output is supported');
    const env = process.env;
    const key = 'PLAYWRIGHT_' + format.toUpperCase() + '_OUTPUT_';
    let file;
    if (format === 'html') file = resolve(dir, options.outputFolder ?? 'playwright-report');
    if (format === 'json' || format === 'junit') {
      if (env[key+'FILE']) file = resolve(env[key+'FILE']);
      else if (env[key+'NAME']) file = resolve(env[key+'DIR'] || dir, env[key+'NAME']);
      else if (options.outputFile) file = resolve(dir, options.outputFile);
    }
    if (file && (files.includes(file) || destinations.has(file))) throw Error('Conflicting report destination: ' + file);
    if (file) destinations.add(file);
    return {format, file, options};
  });
  const report = await mergeBlobs(files);
  for (const {format, file, options} of targets) {
    if (format === 'null') continue;
    if (format === 'failures') {
      process.stdout.write(failureOutput(report, {quiet:config.quiet,
        omitTags:flag(process.env.PLAYWRIGHT_FAILURES_OMIT_TAGS, options.omitTags), slow:config.reportSlowTests}));
      continue;
    }
    const filtered = ['json','html','junit'].includes(format) && onlyFailures(format, options, process.env);
    const view = filtered ? failureReport(report) : report;
    if (format === 'html') {
      htmlReport(view, file, await htmlArchive(view));
      continue;
    }
    const content = format === 'json' ? JSON.stringify(view,null,2) + '\n' :
      format !== 'junit' ? terminal(view, format) :
        filtered || options.includeRetries ? junit(view,{options,onlyFailures:filtered,env:{},
          configDir:dir,cwd:process.cwd(),path:file}, path => path) : junitReport(view, options);
    if (file) {
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, content);
    } else process.stdout.write(content);
  }
}

try { await main(); }
catch (error) {
  console.error('merge-reports: ' + error.message);
  process.exitCode = 1;
}
