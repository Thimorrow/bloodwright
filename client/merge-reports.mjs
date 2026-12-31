// Merge trusted local v2 reports. Never load a project or run test callbacks
// implicitly. Only an explicit --config loads user code.
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { mergeBlobs } from './project-blob.mjs';
import { createReport, reporterEntries, reportTarget } from './project-report.mjs';
import { hookRequire, loadProjectModule, projectResolver } from './project-resolver.mjs';
import { modelFromData } from './report-model.mjs';
import { isCommonJS } from './module-transform.mjs';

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

async function main() {
  const {values, positionals} = parseArgs({allowPositionals:true, options:{
    config:{type:'string',short:'c'}, reporter:{type:'string'}, help:{type:'boolean',short:'h'},
  }});
  if (values.help) {
    console.log('Usage: merge-reports [-c CONFIG] [--reporter NAMES] [DIR]\nReporters: list, line, dot, failures, github, json, junit, html, blob, perfetto, null or the path of a custom reporter');
    return;
  }
  if (positionals.length > 1) throw Error('Expected one directory containing blob reports');
  const directory = resolve(positionals[0] ?? '.');
  const files = readdirSync(directory,{withFileTypes:true}).filter(entry => entry.isFile() && entry.name.endsWith('.zip'))
    .map(entry => join(directory, entry.name)).sort();
  const configFile = values.config && resolve(values.config);
  const config = await settings(configFile);
  const configDir = configFile ? dirname(configFile) : process.cwd();
  const extra = process.env.PW_TEST_REPORTER;
  const reporter = [...reporterEntries(values.reporter || (config.reporter ?? 'list')), ...extra ? [[extra]] : []];
  // The same file can have several paths through links.
  function real(path) {
    const tail = [];
    let parent = resolve(path);
    while (!existsSync(parent) && dirname(parent) !== parent) {
      tail.push(basename(parent));
      parent = dirname(parent);
    }
    return join(realpathSync(parent), ...tail.reverse());
  }
  const targets = reporter.map(([name, options]) => reportTarget(name, options, configDir)).filter(Boolean).map(real);
  const inputs = files.map(real);
  const conflict = targets.find((path, index) => inputs.includes(path) || targets.indexOf(path) !== index);
  if (conflict) throw Error('Conflicting report destination: ' + conflict);
  const settled = {configFile, quiet:config.quiet ?? false, reporter,
    reportSlowTests:config.reportSlowTests === undefined ? {max:5, threshold:300_000} : config.reportSlowTests};
  const hooks = registerHooks({load:loadProjectModule, resolve:projectResolver()});
  let report;
  try { report = await createReport(reporter, 'merge', {configDir}); } finally { hooks.deregister(); }
  const status = message => { if (!report.prints) console.log(message); };
  status('merging reports from ' + directory);
  if (!files.length) throw Error('No report files found in ' + directory);
  const data = await mergeBlobs(files, directory, {onStatus:status, reportConfig:settled,
    ...(configFile && {rootDir:resolve(configDir, config.testDir ?? '.')})});
  report.configure({...data.config, configDir}, data);
  const {root, timeline} = modelFromData(data);
  report.begin(root);
  for (const stream of ['stdout','stderr']) for (const chunk of data[stream]) report.output(stream, report.chunk(chunk));
  for (const {test, result} of timeline) report.replay(test, {...result, expectedStatus:test.expectedStatus});
  for (const {worker, ...error} of data.errors) report.onError(error, worker);
  // Failed tests are no failure of the merge. Only a broken reporter is.
  const failed = data.errors.length || data.stats.unexpected;
  await report.end(data.runStatus === 'passed' && failed ? 'failed' : data.runStatus, {startTime:new Date(data.stats.startTime), duration:data.stats.duration});
  if (report.broken) process.exitCode = 1;
}

try { await main(); }
catch (error) {
  console.error('merge-reports: ' + error.message);
  process.exitCode = 1;
}
