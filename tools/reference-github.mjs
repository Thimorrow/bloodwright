import { relative, resolve } from 'node:path';
import { stripVTControlCharacters as strip } from 'node:util';
import { cases } from './reference-blob.mjs';
import { diagnosticText } from './reference-diagnostics.mjs';
import { streamText } from './reference-junit.mjs';

function escape(value) {
  return strip(String(value)).replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function command(kind, properties, message) {
  const fields = Object.entries(properties).map(([key, value]) =>
    key + '=' + escape(value).replaceAll(':', '%3A').replaceAll(',', '%2C'));
  return '::' + kind + ' ' + fields.join(',') + '::' + escape(message) + '\n';
}

const separator = text => (strip(text) + ' ').padEnd(100, '─');
const elapsed = ms => ms < 1000 ? Math.round(ms) + 'ms' : Math.round(ms / 100) / 10 + 's';

export function githubOutput(report, {cwd, workspace, omitTags, slow = {threshold:15000, max:5}, didNotRun = 0, dot, quiet}) {
  const root = resolve(cwd, workspace || '.');
  const projects = new Map(report.config.projects.map(p => [p.id, p.testDir]));
  const timings = new Map();
  const groups = {failed:[], interrupted:[], flaky:[]};
  let output = '', index = 0;
  for (const {parents, spec, test} of cases(report)) {
    const file = resolve(projects.get(test.projectId), spec.file);
    const prefix = test.projectName ? '[' + test.projectName + '] › ' : '';
    let title = prefix + relative(report.config.rootDir, file) + ':' + spec.line + ':' + spec.column +
      ' › ' + [...parents, spec.title].join(' › ');
    if (!omitTags) for (const tag of spec.tags) if (!title.includes('@' + tag)) title += ' @' + tag;
    for (const result of test.results) {
      const key = prefix + file;
      if (!timings.has(key)) timings.set(key, {file, ms:0, workers:new Set()});
      const timing = timings.get(key);
      timing.ms += result.duration;
      timing.workers.add(result.workerIndex);
      if (!quiet) output += streamText(result.stdout) + streamText(result.stderr);
      if (dot) output += result.status === 'skipped' ? '°' : result !== test.results.at(-1) ? '×' :
        test.status === 'flaky' ? '±' : result.status === test.expectedStatus ? '·' : result.status === 'timedOut' ? 'T' : 'F';
    }
    const interrupted = test.results.some(r => r.status === 'interrupted');
    if (!interrupted && !['unexpected','flaky'].includes(test.status)) continue;
    groups[interrupted ? 'interrupted' : test.status === 'flaky' ? 'flaky' : 'failed'].push(title);
    if (interrupted && !test.results.some(r => r.errors.length)) continue;
    const header = separator('  ' + (++index) + ') ' + title);
    output += '\n';
    for (const result of test.results) {
      const errors = [...result.errors];
      if (result.status === 'passed' && test.expectedStatus === 'failed') errors.unshift({message:'Expected to fail, but passed.'});
      if (result.status === 'interrupted') errors.unshift({message:'Test was interrupted.'});
      for (const error of errors) {
        const site = error.location;
        const fields = {file:relative(root, site?.file ? resolve(cwd, site.file) : file), title};
        if (site) Object.assign(fields, {line:site.line, col:site.column});
        const retry = result.retry ? '\n\n' + separator('    Retry #' + result.retry) : '';
        const body = diagnosticText(error).replace(/^(?=.+$)/gm, '    ');
        output += command('error', fields, header + retry + '\n' + body);
      }
    }
  }
  if (output && !output.endsWith('\n')) output += '\n';
  for (const error of report.errors) {
    // Worker shutdown diagnostics already include the source frame as text.
    const message = diagnosticText(error).replace(/\n(?= +(?:>|\d+) +\d* *\|)/, '\n\n');
    output += command('error', {}, message);
  }
  if (slow) {
    const entries = [...timings.values()].filter(t => t.workers.size === 1 && t.ms > slow.threshold).sort((a,b) => b.ms - a.ms);
    for (const {file:path, ms} of entries.slice(0, slow.max || entries.length)) {
      const file = relative(root, path);
      output += command('warning', {title:'Slow Test', file}, file + ' took ' + elapsed(ms));
    }
  }
  const summary = [];
  for (const [status, titles] of Object.entries(groups)) {
    if (titles.length) summary.push('  ' + titles.length + ' ' + status, ...titles.map(t => separator('    ' + t)));
  }
  const {skipped, expected, duration} = report.stats;
  if (skipped) summary.push('  ' + skipped + ' skipped');
  if (didNotRun) summary.push('  ' + didNotRun + ' did not run');
  if (expected) summary.push('  ' + expected + ' passed (' + elapsed(duration) + ')');
  const count = report.errors.length;
  if (count && (expected || index)) summary.push('  ' + (count === 1 ? '1 error was' : count + ' errors were') +
    ' not a part of any test, see above for details');
  return output + command('notice', {title:'🎭 Playwright Run Summary'}, summary.join('\n'));
}
