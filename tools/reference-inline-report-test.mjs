import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInlineTest } from './reference-inline.mjs';

async function inDirectory(body) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-report-'));
  try { return await body(dir); }
  finally { rmSync(dir, {recursive:true, force:true}); }
}

const run = (files, params, env) => inDirectory(dir => runInlineTest({outputPath:() => dir}, files, params, env));
const preamble = "import { test, expect } from '@playwright/test';\n";

test('line output keeps module writes in order and prints the shuffle seed', async () => {
  const result = await run({
    'helper.js': "console.log('%%helper');",
    'a.spec.ts': preamble + `require('./helper');
      test('runs', () => console.log('%%body'));`,
  }, {reporter:'line', shuffle:'42', workers:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.match(result.output, /\(shuffle seed 42\)/);
  assert.deepEqual(result.outputLines, ['helper', 'helper', 'body']);
});

test('default output preserves worker colors and honors DEBUG_COLORS', async () => {
  const files = {'a.spec.ts': preamble + `
    import debug from 'debug';
    test('logs', () => {
      console.log({flag:true});
      const log = debug('example');
      log.color = 34;
      log('message');
    });`};
  for (const DEBUG_COLORS of [undefined, '0']) {
    const result = await run(files, {}, {DEBUG:'example', DEBUG_COLORS});
    assert.equal(result.exitCode, 0, result.output);
    assert.match(result.rawOutput, /flag: \x1b\[33mtrue/);
    assert.equal(result.rawOutput.includes('\x1b[38;5;34;1mexample'), DEBUG_COLORS !== '0');
    assert.doesNotMatch(result.output, /\x1b/);
  }
});

test('custom reporters receive inherited tags and suite options for skipped tests', async () => {
  const result = await run({
    'playwright.config.ts': "export default {tag:'@global', reporter:'./reporter'};",
    'reporter.ts': `export default class {
      onTestEnd(t) { console.log('%%' + [t.title, ...t.tags, t.timeout, t.retries].join(' ')); }
    }`,
    'a.spec.ts': preamble + `
      test.describe.configure({timeout:1234, retries:3});
      test('first', () => {});
      test.skip('second', {tag:'@local'}, () => {});
      test('third', () => {});`,
  }, {workers:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.outputLines, ['first @global 1234 3', 'second @global @local 1234 3', 'third @global 1234 3']);
  assert.deepEqual(result.report.suites[0].specs[1].tags, ['local']);
});

test('dot progress includes blocked siblings on each beforeAll retry', async () => {
  const result = await run({'a.spec.ts': preamble + `
    test.beforeAll(() => { throw Error('hook'); });
    test('first', () => {});
    test('second', () => {});`}, {reporter:'dot', retries:2});
  assert.equal(result.didNotRun, 1);
  assert.equal(result.output.split('\n')[2], '×°×°F°');
});

test('JSON step failures include source context without changing the original error', async () => {
  const result = await run({'a.spec.ts': preamble + `
    test('fails', () => test.step('inner', () => {
      expect(2 + 2).toBe(5);
    }));`});
  const attempt = result.report.suites[0].specs[0].tests[0].results[0];
  assert.match(attempt.errors[0].message, /test\.step\('inner'/);
  assert.match(attempt.errors[0].message, /expect\(2 \+ 2\).toBe\(5\)/);
  assert.doesNotMatch(attempt.error.message, /test\.step/);
});
