import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { cases } from './project-blob.mjs';

export function flag(value, fallback = false) {
  return value == null ? fallback : !['0', 'false', ''].includes(String(value));
}

export function onlyFailures(format, options, env, list = false) {
  return !list && flag(env['PLAYWRIGHT_' + format.toUpperCase() + '_ONLY_FAILURES'], options?.onlyFailures ?? false);
}

// Filter individual project runs, including their full attempt histories.
// Never prune the shared report or recompute the command's exit status.
export function failureReport(report) {
  const stats = {...report.stats, expected:0, skipped:0, unexpected:0, flaky:0};
  function prune(suites) {
    return (suites ?? []).flatMap(suite => {
      const specs = suite.specs.flatMap(spec => {
        const tests = spec.tests.filter(test => ['unexpected','flaky'].includes(test.status) ||
          test.results.some(result => result.status === 'interrupted'));
        for (const test of tests) ++stats[test.status];
        return tests.length ? [{...spec, tests}] : [];
      });
      const children = prune(suite.suites);
      return specs.length || children.length ? [{...suite, specs, suites:children}] : [];
    });
  }
  return {...report, stats, suites:prune(report.suites)};
}

export function diagnosticText(error, compact = false) {
  let text = error.message ?? error.value;
  if (error.snippet && !compact) text += '\n' + error.snippet.split('\n').map(l => ' ' + l).join('\n');
  if (error.stack?.startsWith(error.message)) text += error.stack.slice(error.message.length);
  if (error.cause) text += '\n[cause]: ' + diagnosticText(error.cause, compact);
  return text;
}

export function failurePrinter(write) {
  const indices = new Map();
  let newline = false;
  function stream(text) {
    if (!text) return;
    write(text);
    newline = !text.endsWith('\n');
  }
  function attempt(key, title, result, expectedStatus) {
    const {status,retry,duration} = result;
    if (status === 'skipped') return;
    const passed = !result.unexpected && status === expectedStatus;
    if (passed && !(retry && status === 'passed' && indices.has(key))) return;
    if (!indices.has(key)) indices.set(key, indices.size + 1);
    const lines = ['  ' + indices.get(key) + ') ' + title, ''];
    if (passed) {
      lines.push('    Passed on retry #' + retry + ' (' + duration + 'ms).');
    } else {
      if (retry) lines.push('    Retry #' + retry);
      const errors = result.errors?.length ? result.errors : [result.error ?? {message:
        status === 'passed' ? 'Expected to fail, but passed.' : 'Test ' + status}];
      for (const error of errors) {
        const text = diagnosticText(error);
        lines.push(...text.split('\n').map(line => '    ' + line));
      }
    }
    stream((newline ? '\n' : '') + lines.join('\n') + '\n\n');
  }
  return {stream, attempt};
}

function reportStats(tests) {
  const stats = {total:tests.length, expected:0, skipped:0, unexpected:0, flaky:0};
  for (const test of tests) ++stats[test.outcome];
  stats.ok = !stats.unexpected;
  return stats;
}

export async function htmlArchive(report, viewer = false) {
  const require = createRequire(new URL('../bench/package.json', import.meta.url));
  const {yazl} = require('playwright-core/lib/utilsBundle');
  const zip = new yazl.ZipFile();
  const add = (name, value) => zip.addBuffer(Buffer.from(JSON.stringify(value)), name);
  const files = [];
  const all = [];
  for (const [fileName, entries] of Map.groupBy(cases(report), row => row.spec.file)) {
    const fileId = createHash('sha1').update(fileName).digest('hex').slice(0,20);
    const tests = entries.map(({parents,spec,test}) => ({
      testId:test.id ?? spec.id, title:spec.title, path:parents, projectName:test.projectName,
      location:{file:fileName,line:spec.line,column:spec.column}, tags:spec.tags, annotations:test.annotations,
      outcome:test.status, ok:test.status !== 'unexpected', results:test.results,
      duration:test.results.reduce((n,r) => n + r.duration, 0),
    }));
    if (viewer) for (const [i, row] of tests.entries())
      row.tags = entries[i].test.tags ?? row.tags.map(tag => '@' + tag);
    all.push(...tests);
    add(fileId + '.json', {fileId,fileName,tests});
    const summaries = tests.map(({results,...row}) => !viewer ? row : {...row,
      results:results.map(({startTime, workerIndex, attachments}) => ({startTime, workerIndex,
        attachments:attachments.map(({name, contentType, path}) => ({name, contentType, path}))}))});
    if (viewer) {
      const weight = test => test.outcome === 'unexpected' ? 1000 : test.outcome === 'flaky' ? 1 : 0;
      summaries.sort((a,b) => weight(b) - weight(a));
    }
    files.push({fileId,fileName,stats:reportStats(tests),tests:summaries});
  }
  if (viewer) files.sort((a,b) => (b.stats.unexpected - a.stats.unexpected) * 1000 + b.stats.flaky - a.stats.flaky);
  add('report.json', {files, stats:reportStats(all), errors:viewer ? report.errors.map(error => diagnosticText(error)) : report.errors,
    ...(viewer && {metadata:report.config.metadata ?? {}, options:{}, machines:report.machines ?? [],
      projectNames:report.config.projects.map(project => project.name)}),
    startTime:Date.parse(report.stats.startTime), duration:report.stats.duration});
  zip.end();
  const buffers = [];
  for await (const chunk of zip.outputStream) buffers.push(chunk);
  return Buffer.concat(buffers).toString('base64');
}

export function failureOutput(report, {quiet, omitTags, slow, live = false} = {}) {
  let output = '';
  const printer = failurePrinter(text => { output += text; });
  const timings = new Map();
  for (const {parents,spec,test} of cases(report)) {
    const file = (test.projectName ? '[' + test.projectName + '] › ' : '') + spec.file;
    const name = [...parents,spec.title].join(' › ');
    const tags = omitTags ? [] : (spec.tags ?? []).map(tag => '@' + tag).filter(tag => !name.split(/\s+/).includes(tag));
    const title = file + ':' + spec.line + ':' + spec.column + ' › ' + [name,...tags].join(' ');
    for (const result of test.results) {
      if (!spec.parallel) timings.set(file, (timings.get(file) ?? 0) + result.duration);
      if (live === true || live?.has?.(test.id + ':' + result.retry)) continue;
      if (!quiet) {
        for (const chunk of [...result.stdout,...result.stderr])
          printer.stream(chunk.text ?? Buffer.from(chunk.buffer,'base64').toString());
      }
      printer.attempt(test, title, result, test.expectedStatus);
    }
  }
  if (output && !output.endsWith('\n')) output += '\n';
  for (const error of report.errors) output += diagnosticText(error) + '\n';
  if (report.errors.length) output += '  ' + (report.errors.length === 1 ? '1 error was' : report.errors.length + ' errors were') +
    ' not a part of any test, see above for details\n';
  if (slow) {
    for (const [file, ms] of [...timings].filter(([,n]) => n > slow.threshold).sort((a,b) => b[1]-a[1]).slice(0,slow.max || timings.size))
      output += '  Slow test file: ' + file + ' (' + ms + 'ms)\n';
  }
  for (const [key,label] of [['unexpected','failed'],['flaky','flaky'],['skipped','skipped'],['expected','passed']]) {
    const value = report.stats[key];
    if (value) output += '  ' + value + ' ' + label + (key === 'expected' ? ' (' + Math.round(report.stats.duration) + 'ms)' : '') + '\n';
  }
  return output;
}
