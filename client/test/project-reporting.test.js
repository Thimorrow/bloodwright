import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

function project(t, config) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-reporting-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const write = (name, body) => writeFileSync(join(dir, name), body);
  write('playwright.config.mjs', 'export default {workers:1, ' + config + '};');
  return {write, run(...args) {
    const result = spawnSync(process.execPath, ['client/project-cli.mjs', dir, ...args], {
      encoding:'utf8', timeout:20000, env:{...process.env,BLOOD_LAST_FAILED_FILE:join(dir,'last.json')},
    });
    assert.ifError(result.error);
    return {...result, report:JSON.parse(readFileSync(join(dir,'results.json'),'utf8'))};
  }};
}

test('preprocess cannot hide an independent project that failed discovery', t => {
  const {write, run} = project(t, `projects:[{name:'ok',testMatch:'ok.spec.mjs'},{name:'broken',testMatch:'bad.spec.mjs'}],
    reporter:[['./plan.mjs'],['json',{outputFile:'results.json'}]]`);
  write('plan.mjs', 'export default class { preprocess() {} }');
  write('ok.spec.mjs', "import {test} from '@playwright/test'; test('passes', () => {});");
  write('bad.spec.mjs', "throw Error('broken discovery');");
  const {status, report} = run();
  assert.equal(status, 1);
  assert.match(JSON.stringify(report.errors), /broken discovery/);
});

test('quiet suppresses terminal output but keeps both streams in reports', t => {
  const {write, run} = project(t, "reporter:[['list'],['json',{outputFile:'results.json'}]]");
  write('ok.spec.mjs', `import {test} from '@playwright/test';
    test('logs', () => { console.log('saved out'); console.error('saved err'); });`);
  const {status, stdout, stderr, report} = run('--quiet');
  assert.equal(status, 0, stdout + stderr);
  assert.doesNotMatch(stdout + stderr, /saved out|saved err/);
  const [result] = report.suites[0].specs[0].tests[0].results;
  assert.deepEqual(result.stdout, [{text:'saved out\n'}]);
  assert.deepEqual(result.stderr, [{text:'saved err\n'}]);
});
