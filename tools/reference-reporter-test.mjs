import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInlineTest } from './reference-inline.mjs';
import { diagnostics, originalLocation } from './reference-diagnostics.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-reporting-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return {outputPath:() => dir};
}

test('map inline source names using the supplied map and preserve the generated fallback', () => {
  const map = {version:3, sources:['../src/example.ts'], names:[], mappings:';AACA'};
  const source = '//# sourceMappingURL=data:application/json;base64,' + Buffer.from(JSON.stringify(map)).toString('base64');
  const site = {line:2, column:1};
  assert.deepEqual(originalLocation('/fixture/build/out.js', source, site),
    {file:'/fixture/src/example.ts',line:2,column:1});
  assert.equal(originalLocation('/fixture/build/out.js', '', site), site);
});

test('preserve causes, non-error entries and repeated aggregate children', () => {
  const helper = diagnostics(new Map(), '/fixture');
  const item = new TypeError('inside');
  const parent = new AggregateError([item, 'value', item], 'two', {cause:item});
  const [outer, a, b, c] = helper.flatten([parent]);
  assert.equal(outer.message,'AggregateError: two');
  assert.equal(outer.cause.message,'TypeError: inside');
  assert.deepEqual(a,c);
  assert.equal(b.value, "'value'");
});

test('worker color survives capture and each reporter applies its own ANSI policy', async t => {
  const info = fixture(t);
  const result = await runInlineTest(info, {
    'playwright.config.ts':`export default {reporter:[
      ['list'],
      ['junit', {outputFile:'color.xml'}],
      ['junit', {outputFile:'plain.xml', stripANSIControlSequences:true}],
    ]}`,
    'a.spec.ts':`import {test} from '@playwright/test';
      import {styleText} from 'node:util';
      test('output', () => console.log(styleText('cyan', 'message')));`,
  }, {}, {FORCE_COLOR:'0'});
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes('\x1b[36mmessage\x1b[39m'));
  assert.ok(result.rawOutput.includes('message'));
  assert.ok(!result.rawOutput.includes('\x1b'));
  const xml = name => readFileSync(join(info.outputPath(), name), 'utf8');
  assert.ok(xml('color.xml').includes('<![CDATA[[36mmessage[39m\n]]>'));
  assert.ok(xml('plain.xml').includes('<![CDATA[message\n]]>'));
});

test('a global hook keeps its cleanup closure and passes synthetic state to the worker', async t => {
  const info = fixture(t);
  const files = {
    'playwright.config.ts':"export default {globalSetup:'./setup',reporter:'./reporter.js'}",
    'setup.ts':`export default () => {
      const value = 'fixture';
      process.env.LOCAL_SEED = value;
      return () => console.log('cleanup ' + value);
    }`,
    'reporter.js':"module.exports=class {onBegin(_,s){console.log(s.allTests().length)} onError(e){console.log(e.message,e.location.line)} onEnd(){console.log('end')}}",
    'a.spec.ts':"import {test, expect} from '@playwright/test'; test('one',()=>expect(process.env.LOCAL_SEED).toBe('fixture'));",
  };
  const good = await runInlineTest(info, files);
  assert.equal(good.exitCode, 0);
  assert.equal(good.output,'1\ncleanup fixture\nend\n');
  files['setup.ts'] = "export default () => {\nthrow Error('broke');\n}";
  const bad = await runInlineTest(info, files, {}, {}, {}, true);
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.output,'0\nError: broke 2\nend\n');
});

test('suite deadline keeps real completions, interrupts running work and releases the worker', async t => {
  const info = fixture(t);
  const result = await runInlineTest(info, {
    'playwright.config.ts':'export default {globalTimeout:2000}',
    'a.spec.ts':`import {test} from '@playwright/test';
      import {writeFileSync} from 'node:fs';
      test('done',()=>{});
      test('busy',async()=>{writeFileSync('worker',String(process.pid)); await new Promise(()=>{});});
      test('pending',()=>{throw Error('must not start');});`,
  }, {workers:1});
  assert.equal(result.exitCode, 1);
  assert.deepEqual([result.passed,result.interrupted,result.didNotRun],[1,1,1]);
  assert.match(result.output,/Timed out waiting 2s/);
  const pid = Number(readFileSync(join(info.outputPath(),'worker')));
  assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
});
