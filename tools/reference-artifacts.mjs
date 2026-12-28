// Inline wiring for the upstream trace and artifact retention specs. Traces come
// from Blood; the upstream trace parser reads them with the pinned playwright-core.
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { ZipArchive, ZipWriter } from '../client/har-zip.js';
import { testId } from '../client/project-results.mjs';
import { cases } from './reference-blob.mjs';

// Fixture variables that only change upstream terminal text.
// Source maps are always resolved synchronously here.
export const ignoredFixtureVariable = key =>
  key === 'PLAYWRIGHT_NO_COPY_PROMPT' || key === 'PLAYWRIGHT_WAIT_FOR_SOURCE_MAPS';

// The --trace flag forces the mode and keeps the other configured trace options.
export function forceTrace(use, mode) {
  if (mode === undefined) return use;
  return {...use, trace:{...(typeof use.trace === 'object' ? use.trace : {}), mode}};
}

// Blood records one archive per browser context. Playwright keeps a single
// trace.zip per attempt, so fold the captured parts into one.
export async function mergeTraces(attempt, safe) {
  const parts = (attempt.attachments ?? []).filter(item => item.name === 'trace' && item.path &&
    /^trace(-\d+)?\.zip$/.test(basename(item.path)));
  if (parts.length < 2) return;
  const writer = new ZipWriter(), seen = new Set();
  for (const [index, {path}] of parts.entries()) {
    const zip = await ZipArchive.open(safe(path));
    for (const name of zip.names()) {
      // Event files are per context. Resources are content addressed.
      const entry = /\.(trace|network|stacks|coverage)$/.test(name) ? index + '-' + name : name;
      if (seen.has(entry)) continue;
      seen.add(entry);
      await writer.add(entry, await zip.read(name, 1 << 30));
    }
  }
  const target = safe(join(dirname(parts[0].path), 'trace.zip'));
  const data = Buffer.concat([...writer.output()]);
  for (const {path} of parts) rmSync(safe(path), {force:true});
  writeFileSync(target, data);
  parts[0].path = target;
  // Steps refer to attachments by position.
  const kept = attempt.attachments.filter(item => !parts.slice(1).includes(item));
  const positions = attempt.attachments.map(item => kept.indexOf(parts.includes(item) ? parts[0] : item));
  const remap = steps => {
    for (const step of steps ?? []) {
      if (step.attachmentIndices)
        step.attachmentIndices = [...new Set(step.attachmentIndices.map(index => positions[index]))];
      remap(step.steps);
    }
  };
  remap(attempt.steps);
  attempt.attachments = kept;
}

// The failure summary Playwright leaves in the attempt's output directory.
export function errorContext(info, location, diagnostic) {
  const real = p => { try { return realpathSync(p); } catch { return p; } };
  return ['# Instructions', '', 'A Playwright test failed.', 'Explain the cause briefly and suggest a fix with a code example if possible.', '', '# Test info', '', '- Name: ' + info.titlePath.join(' >> '),
    '- Location: ' + relative(real(process.cwd()), real(info.file)) + (location ? ':' + location.line + ':' + location.column : ''),
    '', '# Error details', '', '```', stripVTControlCharacters(diagnostic), '```', '',
    ...(info._failureSnapshot ? ['# Page snapshot', '', '```yaml', info._failureSnapshot, '```', ''] : [])].join('\n');
}

// The run summary upstream leaves in each output directory, from real outcomes.
export function writeLastRun(report, exitCode, outputDirs) {
  const failedTests = report.config.projects.flatMap(project => [...cases(report)]
    .filter(({test}) => test.projectId === project.id && test.status === 'unexpected')
    .map(({parents, spec, test}) => test.id ??
      testId(project, resolve(project.testDir, spec.file), [...parents, spec.title], test.repeatEachIndex)));
  const content = JSON.stringify({status:exitCode ? 'failed' : 'passed', failedTests}, null, 2);
  for (const dir of new Set(outputDirs)) {
    mkdirSync(dir, {recursive:true});
    // Replace a leftover entry itself. Never write through a link.
    rmSync(join(dir, '.last-run.json'), {force:true});
    writeFileSync(join(dir, '.last-run.json'), content, {flag:'wx', mode:0o600});
  }
}

// The `coverage` reporter. Aggregates the istanbul counters that Blood stored in
// each retained trace. The totals and lcov layout follow Playwright's reporter
// (Apache-2.0, see PLAYWRIGHT-LICENSE). No HTML report is produced.
export async function coverageReport(report, {outputDir}, {cwd, safe}) {
  const require = createRequire(import.meta.url);
  const {utils, iso} = require('../bench/node_modules/playwright-core/lib/coreBundle.js');
  const traces = new Set([...cases(report)].flatMap(({test}) => test.results)
    .flatMap(result => result.attachments ?? [])
    .filter(attachment => attachment.name === 'trace' && attachment.path)
    .map(attachment => attachment.path));
  const coverage = new Map();
  for (const trace of traces) {
    const zip = new utils.ZipFile(safe(trace));
    try {
      for (const entry of await zip.entries())
        if (/(^|-)trace\.coverage$/.test(entry))
          iso.mergeIstanbulCoverage(coverage, JSON.parse((await zip.read(entry)).toString('utf8')));
    } catch {
      // As upstream, a damaged or discarded trace contributes nothing.
    } finally { zip.close(); }
  }
  if (!coverage.size) return ['', 'No code coverage was collected.',
    'Make sure the application under test is built with istanbul instrumentation',
    '(e.g. vite-plugin-istanbul or babel-plugin-istanbul) so that pages expose window.__coverage__,',
    "and that tracing is configured with coverage, e.g. trace: { mode: 'on', coverage: true }.",
    'Coverage is aggregated from the tests whose traces are kept.', ''].join('\n');

  const folder = safe(outputDir);
  const merged = iso.sortedIstanbulCoverage(coverage);
  const totals = Object.fromEntries(['statements', 'branches', 'functions', 'lines']
    .map(key => [key, {covered:0, total:0}]));
  const count = (metric, hits) => {
    for (const hit of hits) {
      ++totals[metric].total;
      if (hit > 0) ++totals[metric].covered;
    }
  };
  const lcov = [];
  for (const [file, data] of Object.entries(merged)) {
    const lines = new Map();
    for (const [key, {start}] of Object.entries(data.statementMap))
      lines.set(start.line, Math.max(lines.get(start.line) ?? 0, data.s[key] ?? 0));
    count('statements', Object.values(data.s));
    count('functions', Object.values(data.f));
    count('branches', Object.values(data.b).flat());
    count('lines', lines.values());
    lcov.push('SF:' + file);
    for (const [key, fn] of Object.entries(data.fnMap))
      lcov.push('FN:' + fn.decl.start.line + ',' + fn.name, 'FNDA:' + (data.f[key] ?? 0) + ',' + fn.name);
    lcov.push('FNF:' + Object.keys(data.fnMap).length,
      'FNH:' + Object.keys(data.fnMap).filter(key => data.f[key] > 0).length);
    const branches = Object.entries(data.branchMap).flatMap(([key, branch]) => branch.locations.map((location, i) =>
      ({line:location.start?.line ?? branch.loc?.start?.line ?? branch.line ?? 0, key, i, hits:data.b[key]?.[i] ?? 0})));
    lcov.push(...branches.map(({line, key, i, hits}) => 'BRDA:' + [line, key, i, hits].join(',')),
      'BRF:' + branches.length, 'BRH:' + branches.filter(branch => branch.hits > 0).length);
    lcov.push(...[...lines].sort((a, b) => a[0] - b[0]).map(([line, hits]) => 'DA:' + line + ',' + hits),
      'LF:' + lines.size, 'LH:' + [...lines.values()].filter(hits => hits > 0).length, 'end_of_record');
  }
  mkdirSync(folder, {recursive:true});
  writeFileSync(safe(join(folder, 'coverage-final.json')), JSON.stringify(merged));
  writeFileSync(safe(join(folder, 'lcov.info')), lcov.join('\n') + '\n');
  const metric = ({covered, total}) => (total ? (covered / total * 100).toFixed(2) : '100.00') + '% (' + covered + '/' + total + ')';
  return ['', 'Code coverage (' + coverage.size + ' files):',
    '  statements: ' + metric(totals.statements), '  branches:   ' + metric(totals.branches),
    '  functions:  ' + metric(totals.functions), '  lines:      ' + metric(totals.lines),
    'Coverage report written to ' + relative(cwd, folder), ''].join('\n');
}
