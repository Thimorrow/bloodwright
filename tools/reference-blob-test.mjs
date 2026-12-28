import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runInlineTest } from './reference-inline.mjs';
import { cases, mergeBlobs, writeBlob } from './reference-blob.mjs';
import { junit } from './reference-junit.mjs';

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-report-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return {dir, info:{outputPath:() => dir}};
}

const first = `
import {test} from '@playwright/test';
test('success', async ({}, info) => {
  console.log('hello from a');
  await info.attach('sample', {body: Buffer.from([0,1,2]), contentType:'application/octet-stream'});
});
test.skip('not applicable', () => {});
`;
const second = `
import {test, expect} from '@playwright/test';
test('flaky', ({}, info) => expect(info.retry).toBe(1));
test('broken', () => { throw new TypeError('bad input') });
`;

test('merge two real Blood runs and keep failed attempts, streams, attachments and skips', async t => {
  const {dir, info} = project(t);
  const a = await runInlineTest(info, {'a.test.js':first}, {reporter:'blob'});
  assert.equal(a.exitCode, 0);
  const b = await runInlineTest(info, {'b.test.js':second,
    'playwright.config.js':"module.exports={reporter:[['blob',{fileName:'part-b.zip'}]]}"},
    {retries:1}, {}, {additionalArgs:['b.test.js']});
  assert.equal(b.exitCode, 1);
  const paths = ['report.zip','part-b.zip'].map(p => join(dir,'blob-report',p));
  const merged = await mergeBlobs(paths);
  assert.deepEqual([...cases(merged)].map(c => [c.spec.title, c.test.status, c.test.results.map(r => r.status)]), [
    ['success','expected',['passed']], ['not applicable','skipped',['skipped']],
    ['flaky','flaky',['failed','passed']], ['broken','unexpected',['failed','failed']],
  ]);
  const result = [...cases(merged)][0].test.results[0];
  assert.equal(result.stdout[0].text, 'hello from a\n');
  assert.equal(result.attachments[0].body,'AAEC');
  const xml = junit(merged,{cwd:dir,configDir:dir,env:{},options:{includeRetries:true}}, p => p);
  assert.match(xml, /tests="4" failures="0" errors="1" skipped="1"/);
  assert.match(xml, /<flakyFailure/);
  assert.match(xml, /<rerunError/);
  // Like Playwright, equal reports keep their tests apart.
  const twice = [...cases(await mergeBlobs([paths[0], paths[0]]))].map(c => c.test.id);
  assert.equal(new Set(twice).size, 4);
  const invalid = join(dir,'truncated.zip');
  writeFileSync(invalid, readFileSync(paths[0]).subarray(0, 60));
  await assert.rejects(mergeBlobs([invalid]));

  // The actual pinned CLI must also consume the two archives.
  const data = cli(dir, ['merge-reports', '--reporter=json', 'blob-report'], 0);
  assert.equal(data.stats.expected, 1);
  assert.equal(data.stats.unexpected, 1);
  assert.equal(data.stats.flaky, 1);
  assert.equal(data.stats.skipped, 1);
  assert.deepEqual([...cases(data)].map(c => c.spec.id).sort(), [...cases(merged)].map(c => c.test.id).sort());
});

function cli(dir, args, expected) {
  const result = spawnSync(process.execPath, [resolve('bench/node_modules/@playwright/test/cli.js'), ...args],
    {cwd:dir, encoding:'utf8', env:{PATH:process.env.PATH, HOME:dir}, timeout:20000});
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr + result.stdout);
  if (args[0] === 'merge-reports') return JSON.parse(result.stdout);
}

test('replay a real Playwright archive including a failed attempt and nested steps', async t => {
  const {dir} = project(t);
  mkdirSync(join(dir,'node_modules'));
  symlinkSync(resolve('bench/node_modules/@playwright'), join(dir,'node_modules/@playwright'));
  writeFileSync(join(dir,'a.spec.js'), first + "\ntest('error', async () => { await test.step('inner', async () => {throw Error('real failure');}); });");
  cli(dir, ['test','--workers=1','--reporter=blob'], 1);
  const report = await mergeBlobs([join(dir,'blob-report/report.zip')]);
  const rows = [...cases(report)];
  assert.deepEqual(rows.map(r => r.test.status), ['expected','skipped','unexpected']);
  assert.equal(rows[0].test.results[0].attachments[0].body, 'AAEC');
  const failed = rows[2].test.results[0];
  assert.match(failed.errors[0].message, /real failure/);
  assert.ok(failed.steps.some(step => step.title === 'inner' && step.error));
});

test('preserve config fields, strip webServer in archives, keep per-report projects, step params, progress, and tag error prefixes', async t => {
  const {dir} = project(t);
  const blobDir = join(dir, 'blob-report');
  const startTime = new Date(1700000000000).toISOString();
  const makeShard = (projectName, testTitle, workerIndex) => ({
    config: {
      rootDir: dir,
      workers: 1,
      globalTimeout: 202300,
      maxFailures: 3,
      failOnFlakyTests: true,
      forbidOnly: true,
      metadata: { env: 'ci', actualWorkers: 1 },
      webServer: { command: 'echo secret-top-level' },
      projects: [
        { name: 'setup', id: 'setup', timeout: 30000, retries: 0, testDir: dir, outputDir: join(dir, 'out'), webServer: { command: 'echo secret-setup' } },
        { name: projectName, id: projectName, timeout: 30000, retries: 0, workers: 10, testDir: dir, outputDir: join(dir, 'out') },
      ],
    },
    suites: [{
      title: 'a.test.js', file: 'a.test.js', line: 0, column: 0,
      specs: [
        {
          title: 'setup-' + testTitle, file: 'a.test.js', line: 1, column: 1, tags: [], parallel: false,
          tests: [{
            projectId: 'setup', projectName: 'setup', expectedStatus: 'passed', annotations: [],
            results: [{
              status: 'passed', retry: 0, workerIndex, parallelIndex: 0, duration: 1,
              startTime, stdout: [], stderr: [], errors: [], annotations: [], attachments: [],
            }],
          }],
        },
        {
          title: testTitle, file: 'a.test.js', line: 2, column: 1, tags: [], parallel: false,
          tests: [{
            projectId: projectName, projectName, expectedStatus: 'passed', annotations: [],
            results: [{
              status: 'passed', retry: 0, workerIndex, parallelIndex: 0, duration: 5,
              startTime, stdout: [], stderr: [], errors: [], annotations: [], attachments: [],
              steps: [{
                title: 'my step', category: 'test.step', startTime, duration: 3,
                subtitle: 'my subtitle', params: { foo: 'bar', count: 7 },
              }],
            }],
          }],
        },
      ],
      suites: [],
    }],
    errors: projectName === 'p1' ? [{ message: 'Error: teardown boom', stack: 'Error: teardown boom' }] : [],
    stats: { expected: 1, unexpected: 0, skipped: 0, flaky: 0, startTime, duration: 10 },
  });
  const s1 = join(blobDir, 'report-1.zip');
  const s2 = join(blobDir, 'report-2.zip');
  await writeBlob(s1, makeShard('p1', 't1', 0), p => p, { tags: ['@macos-tag'] });
  await writeBlob(s2, makeShard('p2', 't2', 0), p => p, { tags: ['@linux-tag'] });

  // Archive must never leak webServer details.
  const { ZipFile } = (await import('../bench/node_modules/playwright-core/lib/coreBundle.js')).default.utils;
  for (const zipPath of [s1, s2]) {
    const zip = new ZipFile(zipPath);
    try {
      const raw = (await zip.read('report.jsonl')).toString();
      assert.doesNotMatch(raw, /webServer|secret-top-level|secret-setup/);
    } finally { zip.close(); }
  }

  const statuses = [];
  const merged = await mergeBlobs([s1, s2], blobDir, {
    onStatus: message => statuses.push(message),
    reportConfig: { quiet: false, reportSlowTests: { max: 2, threshold: 1000 } },
  });
  assert.deepEqual(statuses, [
    'extracting: blob-report/report-1.zip',
    'extracting: blob-report/report-2.zip',
    'merging events',
    'building final report',
    'finished building report',
  ]);
  assert.deepEqual(merged.machines.map(({tag, duration}) => [tag, duration]), [
    [['@macos-tag'], 10], [['@linux-tag'], 10],
  ]);
  assert.equal(merged.config.globalTimeout, 202300);
  assert.equal(merged.config.maxFailures, 3);
  assert.equal(merged.config.failOnFlakyTests, true);
  assert.equal(merged.config.forbidOnly, true);
  assert.equal(merged.config.workers, 2);
  assert.equal(merged.config.metadata.env, 'ci');
  assert.equal(merged.config.metadata.actualWorkers, 2);
  assert.equal(merged.config.webServer, null);
  assert.equal(merged.config.quiet, false);
  assert.ok(merged.config.version);
  assert.deepEqual(merged.config.reportSlowTests, { max: 2, threshold: 1000 });
  assert.deepEqual(merged.config.projects.map(p => p.name), ['setup', 'p1', 'setup', 'p2']);
  assert.equal(new Set(merged.config.projects.map(p => p.id)).size, 4);
  assert.deepEqual(merged.config.projects.map(p => p.webServer), [[], [], [], []]);
  assert.equal(merged.errors[0].message, '(@macos-tag) Error: teardown boom');
  const step = [...cases(merged)].find(c => c.spec.title === 't1').test.results[0].steps[0];
  assert.equal(step.subtitle, 'my subtitle');
  assert.deepEqual(step.params, { foo: 'bar', count: 7 });
});

test('path separators are preserved without rootDir override and relocated with override', async t => {
  const {dir} = project(t);
  const { ZipFile } = await import('./reference-zip.mjs');
  const { createWriteStream } = await import('node:fs');
  const { pipeline } = await import('node:stream/promises');
  const zipPath = join(dir, 'win.zip');
  const winRoot = '\\private\\tmp\\dir1';
  const events = [
    { method: 'onBlobReportMetadata', params: { version: 2, pathSeparator: '\\' } },
    { method: 'onConfigure', params: { config: { rootDir: winRoot, workers: 1, metadata: {}, tags: [], globalTimeout: 0, maxFailures: 0 } } },
    { method: 'onProject', params: { project: {
      name: 'p', testDir: '', outputDir: 'out', snapshotDir: '',
      suites: [{
        title: 'tests1\\a.test.js', location: { file: 'tests1\\a.test.js', line: 0, column: 0 },
        entries: [{
          testId: 't1', title: 'math 1', tags: [], repeatEachIndex: 0,
          location: { file: 'tests1\\a.test.js', line: 3, column: 7 },
          annotations: [{ type: 'warning', description: 'Some warning', location: { file: winRoot + '\\tests1\\a.test.js', line: 3, column: 7 } }],
        }],
      }],
    } } },
    { method: 'onBegin' },
    { method: 'onTestBegin', params: { testId: 't1', result: { id: 'r1', retry: 0, workerIndex: 0, parallelIndex: 0, startTime: 0 } } },
    { method: 'onTestEnd', params: {
      test: { testId: 't1', expectedStatus: 'passed', annotations: [{ type: 'warning', description: 'Some warning', location: { file: winRoot + '\\tests1\\a.test.js', line: 3, column: 7 } }] },
      result: { id: 'r1', status: 'passed', duration: 1, errors: [], annotations: [{ type: 'warning', description: 'Some warning', location: { file: winRoot + '\\tests1\\a.test.js', line: 3, column: 7 } }] },
    } },
    { method: 'onEnd', params: { result: { startTime: 0, duration: 1, status: 'passed' } } },
  ];
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from(events.map(e => JSON.stringify(e)).join('\n') + '\n'), 'report.jsonl');
  const done = pipeline(zip.outputStream, createWriteStream(zipPath));
  zip.end();
  await done;

  const preserved = await mergeBlobs([zipPath]);
  assert.equal(preserved.config.rootDir, winRoot);
  assert.equal(preserved.config.projects[0].testDir, winRoot);
  assert.equal(preserved.config.pathSeparator, '\\');
  const preservedCase = [...cases(preserved)][0];
  assert.equal(preservedCase.spec.file, 'tests1\\a.test.js');
  assert.equal(preservedCase.test.annotations[0].location.file, winRoot + '\\tests1\\a.test.js');

  const mergeRoot = join(dir, 'mergeRoot');
  const relocated = await mergeBlobs([zipPath], undefined, { rootDir: mergeRoot });
  assert.equal(relocated.config.rootDir, mergeRoot);
  assert.equal(relocated.config.projects[0].testDir, mergeRoot);
  const relocatedCase = [...cases(relocated)][0];
  assert.equal(relocatedCase.spec.file, 'tests1/a.test.js');
  assert.equal(relocatedCase.test.annotations[0].location.file, join(mergeRoot, 'tests1', 'a.test.js'));
});

test('mergeBlobs materializes pre-1.53 attachments embedded on onTestEnd', async t => {
  const {dir} = project(t);
  const fixture = resolve('.reference/playwright/tests/assets/blob-1.52.zip');
  const outDir = join(dir, 'out');
  const merged = await mergeBlobs([fixture], outDir, { rootDir: join(dir, 'mergeRoot') });
  const attachments = [...cases(merged)].flatMap(c => c.test.results.flatMap(r => r.attachments));
  assert.equal(attachments.length, 2);
  assert.ok(attachments.every(a => a.path && a.path.startsWith(outDir)));
});
