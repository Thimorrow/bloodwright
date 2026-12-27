import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runInlineTest } from './reference-inline.mjs';
import { cases, mergeBlobs } from './reference-blob.mjs';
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
