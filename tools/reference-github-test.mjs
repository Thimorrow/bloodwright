import { runInlineTest } from './reference-inline.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeBlob, mergeBlobs } from './reference-blob.mjs';
import { githubOutput } from './reference-github.mjs';
import { reportTargets } from './reference-inline-report.mjs';

const cwd = join(tmpdir(), 'example');
const project = {id:'p', name:'', testDir:cwd, outputDir:join(cwd, 'results')};
function report(results, status) {
  const spec = {file:'demo.js', line:3, column:5, title:'cost: 50%, now', tags:['fast'],
    tests:[{projectId:'p', expectedStatus:'passed', status, results}]};
  return {config:{projects:[project], workers:1, rootDir:cwd}, errors:[],
    stats:{[status]:1, startTime:new Date().toISOString(), duration:320},
    suites:[{title:spec.file, file:spec.file, line:0, column:0, specs:[spec]}]};
}
const passed = {retry:0, duration:160, status:'passed', stdout:[], stderr:[], errors:[], attachments:[]};
const failed = {...passed, status:'failed', errors:[{message:'Error: \x1b[31m%0A\r\nnext: line, 2\x1b[0m',
  location:{file:join(cwd,'other,1.js'), line:9, column:17}}]};

test('CLI and config select GitHub alongside terminal reporters', () => {
  const targets = reportTargets({reporter:'dot,github'}, {}, cwd, cwd, {});
  assert.deepEqual(targets.terminal, ['dot']);
  assert.deepEqual(targets.github, [{}]);
  assert.deepEqual(reportTargets({}, {reporter:[['github',{omitTags:true}]]}, cwd, cwd, {}).github, [{omitTags:true}]);
});

test('retry errors survive a real blob round trip and use distinct property and data escaping', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-report-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'report.zip');
  const input = report([failed, {...failed,retry:1}], 'unexpected');
  await writeBlob(path, input, value => value);
  const options = {cwd, workspace:tmpdir(), dot:true, omitTags:true};
  const text = githubOutput(input, options);
  assert.equal(githubOutput(await mergeBlobs([path], dir), options), text);
  assert.ok(text.startsWith('×F\n::error file=example/other%2C1.js,title=demo.js%3A3%3A5 › cost%3A 50%25%2C now,line=9,col=17::'));
  assert.ok(text.includes(('  1) demo.js:3:5 › cost: 50%25, now ').padEnd(102, '─') + '%0A%0A    Retry #1'));
  assert.ok(text.includes('Error: %250A%0D%0A    next: line, 2'));
  assert.equal(text.match(/::error /g).length, 2);
  assert.ok(text.lastIndexOf('::error') < text.indexOf('::notice'));
});

test('slow files and worker errors precede the summary', () => {
  const input = report([passed], 'expected');
  input.errors.push({message:'Error: teardown\n   2 | abc\n > 3 | def'});
  const text = githubOutput(input, {cwd, workspace:'', slow:{threshold:100,max:0}});
  assert.match(text, /^::error ::Error: teardown%0A%0A/);
  assert.ok(text.includes('::warning title=Slow Test,file=demo.js::demo.js took 160ms\n::notice title=🎭 Playwright Run Summary::  1 passed'));
});

test('flaky cases annotate only failed attempts', () => {
  const text = githubOutput(report([failed,{...passed,retry:1}], 'flaky'), {cwd});
  assert.equal(text.match(/::error /g).length, 1);
  assert.ok(text.includes('now @fast,line=9'));
  assert.ok(text.includes('::  1 flaky'));
});

test('inline merge dispatches dot and GitHub reporters together', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'github-inline-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  await writeBlob(join(dir, 'blob', 'report.zip'), report([failed], 'unexpected'), value => value);
  const result = await runInlineTest({outputPath:() => dir}, {}, {reporter:'dot,github'},
    {GITHUB_WORKSPACE:cwd, PLAYWRIGHT_GITHUB_OMIT_TAGS:'1'}, {}, false, {folder:'blob'});
  assert.ok(result.output.includes('F\n::error file=other%2C1.js,'));
  assert.ok(!result.output.includes('@fast'));
  assert.equal(result.failed, 1);
});
