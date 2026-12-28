// Exercise configured projects in disposable directories, through the public host.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jsonReport } from '../client/project-report.mjs';

const dir = mkdtempSync(join(tmpdir(), 'blood reports #'));
const write = (file, source) => writeFileSync(join(dir,file), source);
const read = file => readFileSync(join(dir,file),'utf8');
function run(args = [], status = 0) {
  const result = spawnSync(process.execPath, ['client/project-cli.mjs',dir,'--json',...args], {
    encoding:'utf8', timeout:45000, env:{...process.env,BLOOD_LAST_FAILED_FILE:join(dir,'last.json')},
  });
  assert.ifError(result.error);
  assert.equal(result.status,status,result.stderr + result.stdout);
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
      onStepEnd(test, result, step) {this.log('step '+step.titlePath().join('/'));}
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
  assert.match(run(['--reporter=null','--global-timeout=1000'],1).errors[0].message,/Global timeout/);

  const specConfig = {rootDir:dir, projects:[{id:'p', name:'p'}]};
  const noAttemptReport = jsonReport(specConfig, {specs:[{
    projectId:'p', path:join(dir, 'a.spec.ts'), title:'example',
    outcome:'unexpected', error:'setup failed', attempts:[],
  }]}, new Date());
  assert.equal(noAttemptReport.suites[0].specs[0].ok, false);
  assert.equal(noAttemptReport.suites[0].specs[0].tests[0].results.length, 1);
  assert.equal(noAttemptReport.suites[0].specs[0].tests[0].results[0].error.message, 'setup failed');

  const withAttemptReport = jsonReport(specConfig, {specs:[{
    projectId:'p', path:join(dir, 'a.spec.ts'), title:'example',
    outcome:'unexpected', error:'setup failed',
    attempts:[{retry:0, duration:10, workerIndex:0, parallelIndex:0, status:'failed', error:'attempt failed'}],
  }]}, new Date());
  assert.equal(withAttemptReport.suites[0].specs[0].tests[0].results.length, 1);
  assert.equal(withAttemptReport.suites[0].specs[0].tests[0].results[0].error.message, 'attempt failed');

  if (process.env.CHROMIUM) {
    write('orders.spec.ts', `
      import {test, expect} from '@playwright/test';
      test('delayed fill uses test budget', async ({page}) => {
        await page.setContent('<script>setTimeout(()=>document.body.innerHTML="<input>",3500)</script>');
        await page.locator('input').fill('ready');
        await expect(page.locator('input')).toHaveValue('ready');
      });
      test('explicit fill timeout still fails', async ({page}) => {
        await page.setContent('<div></div>');
        await expect(page.locator('input').fill('ready', {timeout:200})).rejects.toThrow(/Timeout 200ms/);
      });
    `);
    const delayed = run(['--project=desktop','--reporter=null','--retries=0','--timeout=15000']);
    assert.deepEqual(delayed.specs.map(s => s.attempts[0].status), ['passed', 'passed']);
  }
  console.log('Reporters, attempts, nested steps, project identities, repeat indices and global timeout passed');
} finally { rmSync(dir,{recursive:true,force:true}); }
