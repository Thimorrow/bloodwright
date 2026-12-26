// Inline wiring for the upstream trace and artifact retention specs. Traces come
// from Blood; the upstream trace parser reads them with the pinned playwright-core.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { testId } from '../client/project-results.mjs';
import { cases } from './reference-blob.mjs';

// Fixture variables that only change upstream terminal text.
export const ignoredFixtureVariable = key => key === 'PLAYWRIGHT_NO_COPY_PROMPT';

// The --trace flag forces the mode and keeps the other configured trace options.
export function forceTrace(use, mode) {
  if (mode === undefined) return use;
  return {...use, trace:{...(typeof use.trace === 'object' ? use.trace : {}), mode}};
}

// Playwright writes error-context.md whenever a run retains artifacts.
export const retainsArtifacts = use => ['trace', 'screenshot']
  .some(key => (use?.[key]?.mode ?? use?.[key] ?? 'off') !== 'off');

// The run summary upstream leaves beside retained artifacts, from real outcomes.
export function writeLastRun(report, exitCode, outputDirs) {
  const failedTests = report.config.projects.flatMap(project => [...cases(report)]
    .filter(({test}) => test.projectId === project.id && test.status === 'unexpected')
    .map(({parents, spec, test}) => test.id ??
      testId(project, resolve(project.testDir, spec.file), [...parents, spec.title], test.repeatEachIndex)));
  const content = JSON.stringify({status:exitCode ? 'failed' : 'passed', failedTests}, null, 2);
  for (const dir of new Set(outputDirs)) {
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, '.last-run.json'), content, {flag:'wx', mode:0o600});
  }
}
