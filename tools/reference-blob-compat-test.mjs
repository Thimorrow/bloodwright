import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import core from '../bench/node_modules/playwright-core/lib/coreBundle.js';
import { ZipFile } from './reference-zip.mjs';
import { cases, mergeBlobs, writeBlob } from './reference-blob.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'blood-blob-test-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

test('empty merge folder produces a reportable error', async t => {
  const dir = await fixture(t);
  const report = await mergeBlobs([], dir);
  assert.deepEqual(report.errors, [{message:'No report files found in ' + dir}]);
  assert.deepEqual([...cases(report)], []);
  await assert.rejects(mergeBlobs([]), /No blob reports/);
});

test('default archive follows the package and identifies the local Playwright build', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'package.json'), '{}');
  const rootDir = join(dir, 'nested');
  const report = {config:{projects:[], rootDir, workers:1}, suites:[], errors:[],
    stats:{startTime:new Date().toISOString(), duration:1}};
  await writeBlob(join(rootDir, 'blob-report/report.zip'), report, name => resolve(dir, name));
  const folder = join(dir, 'blob-report');
  assert.deepEqual(await readdir(folder), ['report.zip']);
  const zip = new core.utils.ZipFile(join(folder, 'report.zip'));
  try {
    const metadata = JSON.parse((await zip.read('report.jsonl')).toString().split('\n')[0]);
    assert.equal(metadata.params.userAgent, core.getUserAgent());
  } finally { zip.close(); }
});

test('legacy suites replay in place and unknown versions remain rejected', async t => {
  const dir = await fixture(t);
  const location = {file:'one.ts', line:1, column:1};
  const item = {title:'one', testId:'id', tags:[], location};
  const suites = [{title:'one.ts', location, tests:[], suites:[
    {title:'group', location, tests:[item], suites:[]},
  ]}];
  for (const version of [1,3]) {
    const file = join(dir, version + '.zip');
    const zip = new ZipFile();
    const events = [
      {method:'onBlobReportMetadata', params:{version}},
      {method:'onConfigure', params:{config:{rootDir:dir, workers:1}}},
      {method:'onProject', params:{project:{name:'p', testDir:'', outputDir:'out', suites}}},
      {method:'onBegin'},
      {method:'onTestBegin', params:{testId:'id', result:{id:'r', retry:0, startTime:0}}},
      {method:'onTestEnd', params:{test:{testId:'id', expectedStatus:'passed'}, result:{id:'r', status:'passed', errors:[]}}},
      {method:'onEnd', params:{result:{startTime:0, duration:1}}},
    ];
    zip.addBuffer(Buffer.from(events.map(e => JSON.stringify(e)).join('\n')), 'report.jsonl');
    const done = pipeline(zip.outputStream, createWriteStream(file));
    zip.end();
    await done;
    if (version === 3) await assert.rejects(mergeBlobs([file]), /unsupported/);
    else {
      const report = await mergeBlobs([file]);
      assert.equal(report.stats.expected, 1);
      assert.deepEqual([...cases(report)][0].parents, ['group']);
    }
  }
});
