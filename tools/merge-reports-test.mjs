import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, copyFileSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { cases, mergeBlobs, writeBlob } from '../client/project-blob.mjs';

const root = resolve(import.meta.dirname, '..');
const pw = join(root, 'pw');
const reference = join(root, 'bench/node_modules/@playwright/test/cli.js');
function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood merge '));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  mkdirSync(join(dir,'node_modules'));
  symlinkSync(join(root,'bench/node_modules/@playwright'), join(dir,'node_modules/@playwright'));
  const write = (file, body) => writeFileSync(join(dir,file),body);
  write('playwright.config.cjs',"module.exports={workers:1, retries:1, projects:[{name:'desktop'}]};");
  write('a.spec.js', `
    const {test}=require('@playwright/test');
    test('works', async ({},info)=>{
      await test.step('write',async()=>{console.log('hello from a')});
      await info.attach('proof',{body:Buffer.from([1,2,3]),contentType:'application/octet-stream'});
    });
    test('annotated', ({}, info) => info.annotations.push({type:'note',description:'second active case'}));
    test.skip('disabled',()=>{});
  `);
  write('b.spec.js', `
    const {test, expect}=require('@playwright/test');
    test('flaky',({},info)=>expect(info.retry).toBe(1));
    test('fails',()=>{throw Error('real failure')});
  `);
  const run = (args, code=0, extra={}) => {
    const child = spawnSync(args[0],args.slice(1),{cwd:dir, timeout:30000, encoding:'utf8',
      env:{PATH:process.env.PATH,HOME:dir,BLOOD_LAST_FAILED_FILE:join(dir,'last.json'),...extra}});
    if (child.error) throw child.error;
    assert.equal(child.status,code,child.stderr + child.stdout);
    return child;
  };
  return {dir,write,run};
}

const signature = report => [...cases(report)].map(({spec,test}) =>
  [spec.file,spec.title,test.projectName,spec.id,test.status,test.results.map(r=>[r.retry,r.status])]).sort();

test('merge two real shards from either runner with both CLIs, preserving identities and retries', t => {
  const {dir,write,run} = project(t);
  const runners = [[process.execPath, join(root,'client/project-cli.mjs'),dir], [process.execPath, reference,'test']];
  const signatures = [];
  for (const [i, command] of runners.entries()) {
    const folder = 'reports-' + i;
    mkdirSync(join(dir,folder));
    for (const part of [1,2]) {
      const staging = join(dir,'shard-' + i + '-' + part);
      run([...command, '--reporter=blob','--shard=' + part + '/2'],part === 1 ? 0 : 1,
        {PLAYWRIGHT_BLOB_OUTPUT_DIR:staging});
      const files = readdirSync(staging).filter(f => f.endsWith('.zip'));
      assert.equal(files.length, 1);
      copyFileSync(join(staging, files[0]), join(dir,folder,'part-' + part + '.zip'));
    }
    const read = args => JSON.parse(run([...args,'merge-reports','--reporter','json',folder]).stdout);
    const actual = read([pw]);
    const official = read([process.execPath,reference]);
    assert.deepEqual(signature(actual),signature(official));
    assert.deepEqual(signature(actual).map(row=>row[4]).sort(),['expected','expected','flaky','skipped','unexpected']);
    const first = [...cases(actual)].find(r=>r.spec.title==='works').test.results[0];
    assert.equal(first.attachments[0].body,'AQID');
    assert.ok([...cases(actual)].find(r=>r.spec.title==='annotated').test.annotations.some(a=>a.description==='second active case'));
    assert.ok(first.steps.some(step=>step.title==='write'));
    const failure = [...cases(actual)].find(r=>r.spec.title==='fails').test.results;
    assert.equal(failure.length,2);
    assert.match(failure[1].errors[0].message,/real failure/);
    signatures.push(signature(actual));
  }
  assert.deepEqual(...signatures);
  write('merge.config.cjs', "module.exports={reporter:[['json',{outputFile:'out/results.json'}],['junit',{outputFile:'out/results.xml'}],['html',{outputFolder:'out/html',open:'never'}]]}");
  run([pw,'merge-reports','-c','merge.config.cjs','reports-0']);
  assert.deepEqual(signature(JSON.parse(readFileSync(join(dir,'out/results.json')))),signatures[0]);
  assert.match(readFileSync(join(dir,'out/results.xml'),'utf8'), /real failure/);
  assert.ok(existsSync(join(dir,'out/html/index.html')));
  const output = run([pw,'merge-reports','reports-0']).stdout;
  for (const word of ['2 passed','1 failed','1 flaky','1 skipped']) assert.ok(output.includes(word),output);
});

test('invalid inputs and unsupported reporters fail without replacing an earlier result', t => {
  const {dir,write,run} = project(t);
  mkdirSync(join(dir,'empty'));
  assert.match(run([pw,'merge-reports','empty'],1).stderr,/No report files found in/);
  write('empty/broken.zip','unfinished');
  write('result.json','previous');
  run([pw,'merge-reports','empty','--reporter=json'],1,{PLAYWRIGHT_JSON_OUTPUT_FILE:'result.json'});
  assert.equal(readFileSync(join(dir,'result.json'),'utf8'),'previous');
  assert.match(run([pw,'merge-reports','--reporter=unknown'],1).stderr,/Cannot find module 'unknown'/);
});

test('a merge writes one blob again and never over its inputs', async t => {
  const {dir,run} = project(t);
  // Runs which select other tests get other file names.
  run([pw,'test','--reporter=blob','--project=desktop','a.spec']);
  run([pw,'test','--reporter=blob','--project=desktop','b.spec'],1);
  const files = readdirSync(join(dir,'blob-report')).sort();
  assert.equal(files.length,2);
  const combined = await mergeBlobs(files.map(file => join(dir, 'blob-report', file)));
  const projects = combined.config.projects;
  assert.deepEqual(projects.map(p => p.name), ['desktop', 'desktop']);
  combined.errors = projects.map((project, i) => ({message:'oops', worker:{project, workerIndex:i, parallelIndex:0}}));
  const roundTrip = join(dir, 'round-trip.zip');
  await writeBlob(roundTrip, combined, resolve);
  const reread = await mergeBlobs([roundTrip]);
  assert.deepEqual(reread.errors.map(error => error.worker.project.id), projects.map(p => p.id));
  for (const file of files) assert.match(file,/^report-desktop-[0-9a-f]{7}\.zip$/);
  const read = folder => JSON.parse(run([pw,'merge-reports','--reporter=json',folder]).stdout);
  run([pw,'merge-reports','--reporter=blob','blob-report'],0,{PLAYWRIGHT_BLOB_OUTPUT_DIR:'merged'});
  assert.deepEqual(readdirSync(join(dir,'merged')),['report.zip']);
  assert.deepEqual(signature(read('merged')),signature(read('blob-report')));
  assert.equal([...cases(read('merged'))].find(r=>r.spec.title==='works').test.results[0].attachments[0].body,'AQID');
  const before = readFileSync(join(dir,'merged/report.zip'));
  assert.match(run([pw,'merge-reports','--reporter=blob','merged'],1,{PLAYWRIGHT_BLOB_OUTPUT_DIR:'merged'}).stderr,/Conflicting report destination/);
  assert.deepEqual(readFileSync(join(dir,'merged/report.zip')),before);
  symlinkSync('merged',join(dir,'linked'));
  assert.match(run([pw,'merge-reports','--reporter=json,perfetto','merged'],1,{
    PLAYWRIGHT_JSON_OUTPUT_FILE:'linked/new/report.json', PLAYWRIGHT_PERFETTO_OUTPUT_FILE:'merged/new/report.json',
  }).stderr,/Conflicting report destination/);
  for (const status of ['interrupted','timedout']) {
    const folder = join(dir, status);
    await writeBlob(join(folder, 'report.zip'), {...combined, errors:[], suites:[]}, resolve, {status});
    writeFileSync(join(dir,'status.cjs'), 'module.exports = class { onEnd(result) { console.log(result.status); } }');
    assert.equal(run([pw,'merge-reports','--reporter=./status.cjs',folder]).stdout.trim(),status);
  }
  for (const target of ['merged/report.zip','linked/report.zip'])
    assert.match(run([pw,'merge-reports','--reporter=perfetto','merged'],1,{PLAYWRIGHT_PERFETTO_OUTPUT_FILE:target}).stderr,/Conflicting report destination/);
  assert.deepEqual(readFileSync(join(dir,'merged/report.zip')),before);
});

test('built-in reporters show the steps of a test', t => {
  const {write,run} = project(t);
  write('c.spec.js', `
    const {test}=require('@playwright/test');
    test('nested',()=>test.step('outer',()=>test.step('inner',()=>{throw Error('no')})));
  `);
  const args = [pw,'test','c.spec','--retries=0'];
  for (const reporter of ['line','list','dot']) assert.match(run([...args,'--reporter='+reporter],1).stdout,/nested › outer › inner ─/);
  const [{test:{results:[{steps}]}}] = cases(JSON.parse(run([...args,'--reporter=json'],1).stdout));
  assert.deepEqual([steps[0].title,steps[0].steps[0].title],['outer','inner']);
  // What JSON cannot hold is left out of a step and does not replace the failure.
  write('c.spec.js', `
    const {test,expect}=require('@playwright/test');
    test('big',()=>expect(1n).toBe(2n));
    test('circular',()=>{const a={}; a.b=a; expect(1).toEqual(a)});
  `);
  const {stdout} = run([...args,'--reporter=line'],1);
  assert.match(stdout,/Expected: 2n/);
  assert.match(stdout,/Expected: \{"b": \[Circular\]\}/);
});
