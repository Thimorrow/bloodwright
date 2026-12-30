// Exercise configured projects in disposable directories, through the public host.
import assert from 'node:assert/strict';
import { reporters } from '../client/project-report.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'blood reports #'));
const write = (file, source) => writeFileSync(join(dir,file), source);
const read = file => readFileSync(join(dir,file),'utf8');
function run(args = [], status = 0, checkStderr) {
  const result = spawnSync(process.execPath, ['client/project-cli.mjs',dir,'--json',...args], {
    encoding:'utf8', timeout:45000, env:{...process.env,BLOOD_LAST_FAILED_FILE:join(dir,'last.json')},
  });
  assert.ifError(result.error);
  assert.equal(result.status,status,result.stderr + result.stdout);
  checkStderr?.(result.stderr);
  return JSON.parse(result.stdout);
}
try {
  write('package.json','{"type":"module"}');
  write('reporter.ts', `
    import {appendFileSync} from 'node:fs';
    import type {Reporter} from '@playwright/test/reporter';
    export default class Audit implements Reporter {
      constructor(options) { this.path = options.file; }
      log(line) { appendFileSync(this.path,line+'\\n'); }
      onBegin(config,suite) {
        this.log('begin '+suite.allTests().length);
        this.tests = suite.allTests();
      }
      onTestBegin(test,result) {
        if (!this.tests.includes(test) || !test.results.includes(result)) throw Error('identity');
        this.log(test.parent.project().name+' '+test.title+' '+result.retry);
      }
      onStepEnd(test, result, step) {if (step.category === 'test.step') this.log('step '+step.titlePath().join('/'));}
      onTestEnd(test,result) {this.log('end '+result.status+' '+(result.attachments[0]?.body?.toString() ?? ''));}
      async onEnd(result) {this.log(result.status);}
      onExit() {this.log('exit');}
    }
  `);
  write('playwright.config.ts', `
    import {defineConfig} from '@playwright/test';
    export default defineConfig({
      metadata:{suite:'public'}, expect:{timeout:1200}, retries:1,
      reporter:[['./reporter.ts',{file:'events'}],['json',{outputFile:'out/results.json'}],
        ['junit',{outputFile:'out/junit.xml'}],['html',{outputFolder:'report',open:'never'}]],
      use:{extraHTTPHeaders:{'x-test':'private-header-value'}},
      projects:[{name:'desktop'},{name:'tablet'}]
    });
  `);
  write('orders.spec.ts', `
    import {test, expect} from '@playwright/test';
    import {readFileSync} from 'node:fs';
    test.describe('Orders', {tag:'@api'}, () => {
      test('retry <&>', async ({}, info) => {
        expect(readFileSync('events','utf8')).toContain('begin 6');
        expect(info.config.metadata.suite).toBe('public');
        const mutate = function () { this.x++; return {x:this.x}; };
        const expected = {x:1, toJSON:mutate};
        expect({x:1, toJSON:mutate}).toEqual(expected);
        expect(expected.x).toBe(1);
        expect(info.project.expect.timeout).toBe(1200);
        await info.attach('note',{body:'order '+info.retry});
        await test.step('save', async () => test.step('confirm', async () => {
          expect(info.retry).toBe(1);
        }));
      });
      test.skip('skipped', () => {});
      test('unsafe </summary><script>alert(1)</script>', () => {});
    });
  `);
  const result = run();
  assert.deepEqual(result.stats,{expected:2, unexpected:0, flaky:2, skipped:2});
  const events = read('events');
  assert.match(events,/begin 6\ndesktop retry <&> 0\nstep save\/confirm\nstep save\nend failed order 0/);
  assert.match(events,/end passed order 1/);
  assert.match(events,/passed\nexit\n$/);
  const data = JSON.parse(read('out/results.json'));
  assert.ok(!JSON.stringify(data).includes('private-header-value'));
  const item = data.suites[0].suites[0].specs[0];
  assert.ok(item.line > 0 && item.column > 0);
  assert.deepEqual(item.tags,['api']);
  assert.deepEqual(item.tests.map(t => t.projectName), ['desktop','tablet']);
  assert.deepEqual(item.tests[0].results.map(r => [r.retry,r.status]), [[0,'failed'],[1,'passed']]);
  assert.equal(item.tests[0].results[0].steps[0].steps[0].title,'confirm');
  assert.equal(Buffer.from(item.tests[0].results[0].attachments[0].body,'base64').toString(),'order 0');
  assert.ok(!read('report/index.html').includes('<script>alert(1)</script>'));
  execFileSync('python3',['-c', "import xml.etree.ElementTree as ET, sys; tree=ET.parse(sys.argv[1]); assert len(tree.findall('.//testcase'))==6 and len(tree.findall('.//skipped'))==2",join(dir,'out/junit.xml')]);

  write('orders.spec.ts', `import {test, expect} from '@playwright/test';
    let count = 0;
    test.beforeAll(() => { ++count; });
    test('first', () => { expect(count++).toBe(1); });
    test('second', () => { expect(count).toBe(2); });
    test.afterAll(() => { expect(count).toBe(2); });`);
  const together = run(['--reporter=null','--project=desktop','--workers=2','--repeat-each=2']);
  assert.deepEqual(together.specs.map(s => s.title), ['first','second','first','second']);
  const one = run(['--list','--project=desktop','orders.spec.ts:5']);
  assert.deepEqual(one.specs.map(s => s.title), ['second']);
  assert.equal(run(['--list','--project=desktop','orders.spec.ts:9000'],1).specs.length,0);
  write('orders.spec.ts', `
    import {test, expect} from '@playwright/test';
    test('repeat', async ({},info) => { await info.attach('index',{body:String(info.repeatEachIndex)}); });
  `);
  for (const flags of [['--isolate-tests'],['--reuse-browser']]) {
    const repeated = run(['--reporter=null','--project=desktop','--repeat-each=3','--workers=2',...flags]);
    assert.equal(new Set(repeated.specs.map(s => s.id)).size,3);
    assert.deepEqual(repeated.specs.map(s => Buffer.from(s.attempts[0].attachments[0].body,'base64').toString()), ['0','1','2']);
  }
  write('orders.spec.ts', `import {test, expect} from '@playwright/test';
    test('same name', ({}, info) => expect(info.project.name).toBe('tablet'));
    test('other', () => {});`);
  const previous = run(['--reporter=null','--retries=0'],1);
  assert.equal(previous.stats.unexpected,1);
  assert.deepEqual(run(['--list','--last-failed']).specs.map(s => [s.project,s.title]), [['desktop','same name']]);
  write('orders.spec.ts', `import {test} from '@playwright/test';
    test('same name', () => {}); test('other', () => {});`);
  const repaired = run(['--reporter=null','--last-failed']);
  assert.deepEqual(repaired.specs.map(s => [s.project,s.title]), [['desktop','same name']]);
  assert.equal(run(['--list','--last-failed'],1).specs.length,0);
  write('status.cjs', "module.exports=class { async onEnd(){return {status:'failed'}} }");
  assert.equal(run(['--reporter=./status.cjs'],1).stats.expected,4);
  write('orders.spec.ts', `
    import {test} from '@playwright/test';
    test('longer', async () => {
      test.setTimeout(8000);
      await new Promise(resolve => setTimeout(resolve,2200));
    });
    test('shorter', async () => {
      test.setTimeout(80);
      await new Promise(resolve => setTimeout(resolve,400));
    });
    test('normal again', () => {});
  `);
  const timed = run(['--project=desktop','--reporter=null','--retries=0','--timeout=1800'],1);
  assert.deepEqual(timed.specs.map(s => s.attempts[0].status), ['passed','timedOut','passed']);
  assert.deepEqual(timed.specs.map(s => s.attempts[0].timeout), [8000,80,1800]);
  write('orders.spec.ts', "import {test} from '@playwright/test'; test('wait',async()=>new Promise(r=>setTimeout(r,15000)));");
  assert.match(run(['--reporter=null','--global-timeout=1000'],1).errors[0].message,/Timed out waiting 1s for the test suite to run/);
  write('orders.spec.ts', `
    import {test, expect} from '@playwright/test';
    test('first', async () => test.step('a step', async () => { expect(1).toBe(2); }));
    test('second', async () => {});
    test('conditional', async () => { throw Error('CDN problem'); });
  `);
  for (const strategy of ['deferred', 'isolated', 'immediate', undefined]) {
    write('playwright.config.ts', `
      import {defineConfig} from '@playwright/test';
      export default defineConfig({
        workers:1, retryStrategy:${JSON.stringify(strategy)},
        retries:[{count:1}, {count:2, condition:/CDN problem/}],
      });
    `);
    const report = run([], 1, stderr => {
      const warnings = stderr.split('\n').filter(line => line.includes('retryStrategy'));
      if (strategy === 'deferred' || strategy === 'isolated') {
        assert.equal(warnings.length, 1, stderr);
        assert.match(warnings[0], new RegExp(strategy + '.*immediate'));
      } else assert.deepEqual(warnings, []);
    });
    assert.deepEqual(report.specs.map(spec => spec.attempts.length), [2, 1, 3]);
    if (strategy === 'deferred') run(['--list'], 0, stderr => assert.doesNotMatch(stderr, /retryStrategy/));
  }
  write('playwright.config.ts', 'export default {workers:1,repeatEach:4};');
  write('orders.spec.ts', `import {test, expect} from '@playwright/test';
    test('copies', ({}, info) => expect(info.repeatEachIndex).toBe(0));`);
  write('copies.mjs', `export default class {
    preprocess({suite,testRun}) {
      for (const test of suite.allTests()) {
        if (test.repeatEachIndex === 1) testRun.exclude(test);
        if (test.repeatEachIndex === 2) testRun.skip(test);
        if (test.repeatEachIndex === 3) testRun.fail(test);
      }
    }
  }`);
  for (const flags of [[], ['--isolate-tests']]) {
    const copies = run(['--reporter=./copies.mjs', ...flags]);
    assert.deepEqual(copies.specs.map(s => s.repeat ?? 0), [0,2,3]);
    assert.equal(copies.stats.skipped, 1);
    assert.equal(copies.stats.expected, 2);
  }
  write('playwright.config.ts', "export default {workers:1, retries:[{count:2,condition:/network/}], reporter:[['json',{outputFile:'status.json'}]]};");
  write('orders.spec.ts', "import { test } from '@playwright/test'; test.fail('unexpected', () => {});");
  for (const flags of [[], ['--isolate-tests']]) {
    const [spec] = run(flags, 1).specs;
    assert.equal(spec.attempts.length, 1);
    assert.equal(spec.attempts[0].status, 'unexpectedPass');
  }
  write('orders.spec.ts', "import {test} from '@playwright/test'; test.beforeEach(() => {throw Error('setup')}); test.fail('fails',()=>{});");
  for (const flags of [[], ['--isolate-tests']]) {
    run(flags, 1);
    assert.equal(JSON.parse(read('status.json')).stats.unexpected, 1);
    assert.equal(JSON.parse(read('last.json')).failedTests.length, 1);
  }
  // A worker can die before its begin event or after its live completion.
  write('live.mjs', `import {writeFileSync} from 'node:fs';
    export default class {
      events = [];
      onTestEnd(test, result) { this.events.push([test.id, result.retry]); }
      onBegin(config, suite) { this.suite = suite; }
      onEnd() {
        const results = this.suite.allTests().map(t => t.results.map(r => [r.retry, r.status]));
        writeFileSync(new URL('actual.json', import.meta.url), JSON.stringify([this.events, results, this.suite.allTests().flatMap(t => t.results.flatMap(r => r.stdout))]));
      }
    }`);
  const config = {rootDir:dir, configDir:dir, projects:[{name:'p', id:'p', testDir:dir}], workers:1};
  const live = await reporters('./live.mjs', config, {lastRun:join(dir,'live-last.json')});
  const specs = ['lost','late'].map(id => ({id, path:join(dir,'orders.spec.ts'), projectId:'p',
    definition:{groups:[], annotations:[], title:id, retryRules:[{count:1}]}}));
  live.begin(specs);
  const drain = live.follow(join(dir,'journal'), () => specs);
  const journalEvents = [];
  for (const [testId,retry] of [['lost',1],['late',0]]) {
    journalEvents.push({type:'begin',testId,retry},{finished:true,testId,retry,status:'passed',duration:1,details:[]});
  }
  write('journal', journalEvents.map(e => JSON.stringify(e)).join('\n') + '\n');
  drain();
  specs[0].attempts = [{retry:0,status:'failed',error:'import failed'}, {retry:1,status:'passed'}];
  specs[1].attempts = [{retry:0,status:'failed',error:'Test host failed during teardown'}];
  live.progress(specs);
  await live.finish('failed');
  const [callbacks, results] = JSON.parse(read('actual.json'));
  assert.deepEqual(callbacks.filter(([id]) => id === 'lost'), [['lost',0],['lost',1]]);
  assert.equal(callbacks.filter(([id]) => id === 'late').length,1);
  assert.deepEqual(results, [[[0,'failed'],[1,'passed']], [[0,'failed']]]);
  assert.deepEqual(JSON.parse(read('live-last.json')).failedTests,['late']);
  for (const status of ['interrupted','timedout']) {
    const stopped = await reporters('./live.mjs', config, {});
    stopped.begin(specs);
    const stop = stopped.follow(join(dir,'journal'), () => specs);
    const events = [
      {type:'begin',testId:'late',retry:0},
      {type:'begin',testId:'lost',retry:1},
      {testId:'lost',retry:1,stream:'stdout',text:'retry output'},
      {testId:'lost',retry:1,finished:true,status:'passed',duration:1,details:[]},
      {type:'begin',testId:'late',retry:1},
      {type:'begin',testId:'late',retry:2},
      {type:'begin',testId:'unknown',retry:1},
    ];
    write('journal', events.map(e => JSON.stringify(e)).join('\n') + '\n');
    stop();
    await stopped.finish(status);
    const [ends, attempts, output] = JSON.parse(read('actual.json'));
    assert.deepEqual(output, ['retry output']);
    assert.equal(ends.length, 5);
    assert.deepEqual(attempts, [[[0,'interrupted'],[1,'passed']], [[0,'interrupted'],[1,'interrupted'],[2,'interrupted']]]);
  }
  console.log('Reporters, attempts, nested steps, project identities, repeat indices and global timeout passed');
} finally { rmSync(dir,{recursive:true,force:true}); }
