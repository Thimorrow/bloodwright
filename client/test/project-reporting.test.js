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

test('--last-failed keeps discovery errors when another project recovers', t => {
  const {write,run} = project(t, `projects:[{name:'a',testMatch:'a.spec.mjs'},{name:'b',testMatch:'b.spec.mjs'}],
    reporter:[['json',{outputFile:'results.json'}]]`);
  const load = "import {test} from '@playwright/test'; ";
  write('a.spec.mjs', load + "test('a',()=>{});");
  write('b.spec.mjs', load + "test('b',()=>{throw Error('old')});");
  assert.equal(run().status, 1);
  write('a.spec.mjs', "throw Error('broken import');");
  write('b.spec.mjs', load + "test('b',()=>{});");
  const {status,report} = run('--last-failed');
  assert.equal(status, 1);
  assert.equal(report.stats.expected, 1);
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0].message, /broken import/);
});

test('inherited output keeps UTF-8 at the capture boundary', t => {
  const {write,run} = project(t, "reporter:[['json',{outputFile:'results.json'}]]");
  write('a.spec.mjs', `import {test} from '@playwright/test';
    import {spawnSync} from 'node:child_process';
    test('text',()=>{spawnSync(process.execPath,['-e', "process.stdout.write('a'.repeat(65535)+'💡');process.stderr.write('b'.repeat(65534)+'€')"],{stdio:'inherit'})});`);
  const {status,stdout} = run('--json');
  assert.equal(status,0);
  const [attempt] = JSON.parse(stdout).specs[0].attempts;
  assert.ok(attempt.stdout === 'a'.repeat(65535)+'💡');
  assert.ok(attempt.stderr === 'b'.repeat(65534)+'€');
});

test('projects with the same sanitized name keep separate artifacts', t => {
  const {write,run} = project(t, "projects:[{name:'a b'},{name:'a-b'}],reporter:[['json',{outputFile:'results.json'}]]");
  write('a.spec.mjs', `import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('same',({},info)=>writeFileSync(info.outputPath('marker'),info.project.name,{flag:'wx'}));`);
  const {status,report} = run();
  assert.equal(status,0);
  assert.equal(report.stats.expected,2);
});

test('colored retries fit a narrow terminal with a single ellipsis', async () => {
  const {ListReporter} = await import('../report-terminal.mjs');
  const reporter = new ListReporter();
  reporter.screen.ttyWidth = 10;
  const line = reporter.fit('\x1b[2mvery long title\x1b[22m\x1b[33m (retry #1)\x1b[39m','     1 ');
  assert.equal(line.replace(/\x1b\[\d+m/g,''),'…1)');
  assert.ok(line.endsWith('\x1b[39m'));
});

test('GitHub slow test warnings use a real path and a labeled message', async () => {
  const {GitHubReporter} = await import('../report-terminal.mjs');
  const reporter = new GitHubReporter({});
  reporter.onConfigure({reportSlowTests:{threshold:1,max:5}});
  const file = join(process.env.GITHUB_WORKSPACE || process.cwd(),'a.spec.ts');
  reporter.onBegin({allTests:()=>[]});
  const warnings = [];
  reporter.log = (type,message,opts) => { if (type === 'warning') warnings.push({message,...opts}); };
  reporter.onTestEnd({titlePath:()=>['','desktop'],location:{file},results:[],outcome:()=>'expected'}, {duration:100,workerIndex:0});
  reporter.onEnd({status:'passed'});
  assert.equal(warnings[0].file,'a.spec.ts');
  assert.match(warnings[0].message,/\[desktop\]/);
});

test('list cursor counts visible cells across styled output and wrapping', async () => {
  const {ListReporter} = await import('../report-terminal.mjs');
  const reporter = new ListReporter();
  reporter.screen.ttyWidth = 10;
  reporter.track('\x1b[31mhi\x1b[0m\n');
  assert.deepEqual([reporter.row, reporter.column], [1,0]);
  reporter.track('123456789');
  reporter.track('\x1b[33m💡\x1b[0m');
  assert.deepEqual([reporter.row, reporter.column], [2,2]);
  reporter.track('e\u0301\r\n\x1b[0m');
  assert.deepEqual([reporter.row, reporter.column, reporter.partial], [3,0,false]);
});

test('artifact reservation respects aliases of an existing destination', t => {
  const {write,run} = project(t, "reporter:[['json',{outputFile:'results.json'}]]");
  write('a.spec.mjs', `import {test} from '@playwright/test';
    import {existsSync,symlinkSync,writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    test('Login',({},info)=>{
      writeFileSync(info.outputPath('marker'),'first');
      // Model a case-insensitive lookup on case-sensitive test machines.
      const alias = join(info.project.outputDir,'a-login');
      if (!existsSync(alias)) symlinkSync(info.outputDir,alias,'junction');
    });
    test('login',({},info)=>writeFileSync(info.outputPath('marker'),'second',{flag:'wx'}));`);
  const {status,report} = run();
  assert.equal(status,0,JSON.stringify(report.errors));
  assert.equal(report.stats.expected,2);
});
