import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { cases } from '../client/project-blob.mjs';
import { failureReport } from '../client/report-filter.mjs';

test('prune test runs independently across projects without mutating the source', () => {
  const tests = ['expected','unexpected','flaky','skipped'].map(status => ({status, results:[]}));
  const report = {stats:{duration:17},suites:[{specs:[{tests}],suites:[{specs:[{tests:[tests[0]]}]}]}]};
  const result = failureReport(report);
  assert.deepEqual(result.suites[0].specs[0].tests,tests.slice(1,3));
  assert.equal(result.suites[0].suites.length,0);
  assert.deepEqual(result.stats,{duration:17,expected:0,skipped:0,unexpected:1,flaky:1});
  assert.equal(report.suites[0].suites.length,1);
  assert.equal(report.suites[0].specs[0].tests.length,4);
});

test('public test and merge commands keep the complete archive and filter each output independently', t => {
  const cwd = mkdtempSync(join(tmpdir(),'bw-filter-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const put = (file, text) => writeFileSync(join(cwd,file),text);
  const read = file => readFileSync(join(cwd,file),'utf8');
  const specNames = file => [...cases(JSON.parse(read(file)))].map(c=>c.spec.title).sort();
  const run = (args,code,env={}) => {
    const child = spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:20000,
      env:{PATH:process.env.PATH,HOME:cwd,...env}});
    assert.equal(child.status,code,child.stderr + child.stdout);
    return child;
  };
  const reporters = `[['json',{onlyFailures:true,outputFile:'part.json'}],['json',{outputFile:'all.json'}],
    ['junit',{onlyFailures:true,outputFile:'part.xml'}],['html',{onlyFailures:true,open:'never'}]]`;
  put('playwright.config.cjs',`module.exports={workers:1,retries:1,reporter:[...(${reporters}),['blob'],['failures'],['perfetto',{outputFile:'trace.json'}]]}`);
  put('merge.cjs',`module.exports={reporter:${reporters}}`);
  put('example.spec.js',`
    const {test}=require('@playwright/test');
    test('ok',()=>{});
    test('failed',()=>{throw Error('real error')});
    test('flaky',({},info)=>{if(!info.retry)throw Error('transient')});
    test('expected failure',()=>{test.fail();throw Error('expected')});
  `);
  const cli = [resolve('client/project-cli.mjs'),cwd];
  const merge = [resolve('client/merge-reports.mjs'),'-c','merge.cjs','blob-report'];
  const names = ['expected failure','failed','flaky','ok'];
  const check = () => {
    assert.deepEqual(specNames('part.json'),['failed','flaky']);
    assert.deepEqual(specNames('all.json'),names);
    assert.match(read('part.xml'), /tests="2"/);
    assert.match(read('part.xml'), /<flakyError/);
    assert.match(read('playwright-report/index.html'), /playwrightReportBase64/);
    assert.equal(JSON.parse(read('part.json')).stats.expected,0);
  };
  const result = run(cli,1);
  assert.match(result.stdout,/Passed on retry #1/);
  assert.doesNotMatch(result.stdout,/› ok/);
  assert.equal(JSON.parse(read('trace.json')).traceEvents.filter(e=>e.cat==='test').length,6);
  check();
  put('all.json',''); put('part.json','');
  run(merge,0);
  check();
  run(merge,0,{PLAYWRIGHT_JSON_ONLY_FAILURES:'false'});
  assert.deepEqual(specNames('part.json'),names);
  run([...cli,'--list'],0);
  assert.deepEqual(specNames('part.json'),names);
});

test('failure-only JUnit reports a run that broke before any test', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'blood run errors '));
  t.after(() => rmSync(cwd, {recursive:true,force:true}));
  const put = (name, text) => writeFileSync(join(cwd,name), text);
  put('playwright.config.cjs', `module.exports={globalSetup:'./setup.cjs',reporter:[['junit',{onlyFailures:true,outputFile:'part.xml'}],['blob']]}`);
  put('merge.cjs', `module.exports={reporter:[['junit',{onlyFailures:true,outputFile:'merged.xml'}]]}`);
  put('setup.cjs', `module.exports=()=>{throw Error('no <database>')}`);
  put('example.spec.js', `require('@playwright/test').test('never runs',()=>{})`);
  const run = (file, ...args) => spawnSync(process.execPath, [resolve('client/' + file), ...args], {cwd,encoding:'utf8',timeout:20000,
    env:{...process.env,BLOOD_LAST_FAILED_FILE:join(cwd,'last.json')}});
  const result = run('project-cli.mjs', cwd);
  assert.equal(result.status, 1, result.stderr);
  const merged = run('merge-reports.mjs', '-c', 'merge.cjs', 'blob-report');
  assert.equal(merged.status, 0, merged.stderr);
  for (const file of ['part.xml','merged.xml']) {
    const report = readFileSync(join(cwd,file), 'utf8');
    assert.match(report, /<testsuites [^>]*tests="1" failures="0" errors="1"/);
    assert.match(report, /<testsuite name="Run errors"[\s\S]*<error message="[^"]*no &lt;database&gt;"/);
  }
});
test('public failures output arrives while the next callback is blocked', async t => {
  const cwd = mkdtempSync(join(tmpdir(),'bw-progress-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'playwright.config.cjs'),"module.exports={workers:1,retries:1,reporter:'failures'}");
  writeFileSync(join(cwd,'steps.spec.cjs'),`
    const {test}=require('@playwright/test');
    const fs=require('node:fs');
    async function waitFor(name) {
      while(!fs.existsSync(name)) await new Promise(resolve=>setTimeout(resolve,10));
    }
    test('recovered',{tag:'@runtime'},async ({},info)=>{
      if(!info.retry){process.stdout.write('partial');throw Error('real first failure')}
      console.log('retry waiting');
      await waitFor('resume');
    });
    test('last',async()=>{console.log('last waiting');await waitFor('finish')});
  `);
  const child = spawn(process.execPath,[resolve('client/project-cli.mjs'),cwd],{cwd,timeout:15000,
    env:{PATH:process.env.PATH,HOME:cwd}});
  let log = '', beforeRetry, beforeLast;
  child.stdout.setEncoding('utf8').on('data', chunk => {
    log += chunk;
    if (!beforeRetry && log.includes('retry waiting')) {
      beforeRetry = log;
      writeFileSync(join(cwd,'resume'),'');
    }
    if (!beforeLast && log.includes('last waiting')) {
      beforeLast = log;
      writeFileSync(join(cwd,'finish'),'');
    }
  });
  const [code] = await once(child, 'close');
  assert.equal(code,0,log);
  assert.match(beforeRetry,/partial\n  1\).*@runtime/);
  assert.ok(beforeRetry.indexOf('real first failure') < beforeRetry.indexOf('retry waiting'));
  assert.match(beforeLast,/Passed on retry #1/);
  assert.equal(log.match(/Passed on retry #1/g).length,1);
  assert.match(log,/1 flaky/);
  assert.match(log,/1 passed/);
  assert.doesNotMatch(log,/Running \d+ tests|› last/);
});
