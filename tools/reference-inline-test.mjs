// Local integration checks. No upstream checkout or browser required.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixtureRunner } from '../client/fixtures.js';
import { expectTestHelper, runInlineTest, test, writeFiles } from './reference-inline.mjs';

const dir = mkdtempSync(join(tmpdir(), 'blood-inline-check-'));
const info = { outputPath: () => dir };
try {
  assert.throws(() => writeFiles(info, { '../outside': '' }), /outside project/);
  symlinkSync(dir, join(dir, 'loop'), 'dir');
  assert.throws(() => writeFiles(info, { 'loop/data': '' }), /symlink/);
  await assert.rejects(runInlineTest(info, {}, { unknown: true }), /Unsupported inline option/);
  await assert.rejects(runInlineTest(info, {}, {}, { NODE_OPTIONS: 'x' }), /Unsupported inline option/);
  await assert.rejects(runInlineTest(info, {}, {}, {}, { additionalArgs: ['--foo'] }), /Unsupported inline argument/);
  const files = {
    'a.spec.ts': `
      import { test, expect } from '@playwright/test';
      import { writeFileSync } from 'node:fs';
      test.describe('nested', () => {
        let started = 0;
        test.beforeAll(() => { ++started; console.log('%% setup'); });
        test.afterEach(() => console.log('%% finished'));
        test.afterAll(() => console.log('%% cleanup'));
        test('first', () => {
          expect(started).toBe(1);
          expect(process.env.BLOOD_UPSTREAM_REFERENCE).toBeUndefined();
          writeFileSync('executed', 'yes');
        });
        test('second', () => expect(started).toBe(1));
        test.skip('disabled', () => { throw Error('unreachable'); });
        test.fail('known bug', () => { throw Error('actual failure'); });
        test('regression', () => { throw Error('real error'); });
      });
    `,
  };
  const list = await runInlineTest(info, files, { list: true });
  assert.equal(list.exitCode, 0);
  assert.match(list.output, /Total: 5 tests in 1 file/);
  assert.equal(list.results.length, 0);
  assert.equal(existsSync(join(dir, 'executed')), false);
  const invalidShard = await runInlineTest(info, {}, { shard:'0/3' });
  assert.equal(invalidShard.exitCode, 1);
  assert.match(invalidShard.output, /Invalid shard/);
  assert.equal(existsSync(join(dir, 'executed')), false);
  const emptyShard = await runInlineTest(info, {}, { shard:'2/2' });
  assert.equal(emptyShard.exitCode, 0);
  assert.equal(emptyShard.results.length, 0);
  assert.equal(existsSync(join(dir, 'executed')), false);
  const wrongWeights = await runInlineTest(info, {}, { shard:'1/2' }, { PWTEST_SHARD_WEIGHTS:'1' });
  assert.equal(wrongWeights.exitCode, 1);
  assert.equal(existsSync(join(dir, 'executed')), false);
  const excluded = await runInlineTest(info, { 'exclude.list': 'a.spec.ts' }, { 'test-list-invert': 'exclude.list' });
  assert.equal(excluded.exitCode, 0);
  assert.equal(excluded.results.length, 0);
  assert.equal(existsSync(join(dir, 'executed')), false);
  const filteredDir = mkdtempSync(join(dir, 'selection-'));
  try {
    const filtered = await runInlineTest({outputPath: () => filteredDir}, {
      'playwright.config.ts': `export default { testMatch: '**/*.ts', testIgnore: ['broken.ts', 'playwright.config.ts'] };`,
      '.gitignore': 'ignored/\n!ignored/ok.ts',
      'ignored/bad.ts': `throw Error('excluded by parent rule');`,
      'broken.ts': `throw Error('excluded by testIgnore');`,
      'ignored/ok.ts': `import {test} from '@playwright/test'; test('selected', () => console.log('%% body'));`,
      'node_modules/thirdparty.ts': `throw Error('dependency ran');`,
      'ignored/not-code.txt': 'not code',
    });
    assert.equal(filtered.exitCode, 0, filtered.output);
    assert.equal(filtered.passed, 1);
    assert.deepEqual(filtered.outputLines, ['body']);
    assert.equal(filtered.report.suites[0].file, 'ignored/ok.ts');
  } finally { rmSync(filteredDir, {recursive:true, force:true}); }
  const result = await runInlineTest(info, {});
  assert.equal(result.exitCode, 1);
  const {startTime, duration, ...counts} = result.report.stats;
  assert.deepEqual(counts, {expected:3, unexpected:1, skipped:1, flaky:0});
  assert.ok(Number.isFinite(Date.parse(startTime)));
  assert.ok(Number.isFinite(duration) && duration > 0);
  assert.equal(existsSync(join(dir, 'executed')), true);
  assert.deepEqual(result.outputLines, ['setup', 'finished', 'finished', 'finished', 'finished', 'cleanup']);
  const tests = result.report.suites[0].suites[0].specs.map(spec => spec.tests[0]);
  assert.equal(tests[3].expectedStatus, 'failed');
  assert.equal(tests[3].status, 'expected');
  assert.equal(tests[3].results[0].status, 'failed');
  assert.equal(tests[4].status, 'unexpected');
  assert.match(result.output, /real error/);
  const dynamic = await runInlineTest(info, {
    'a.spec.ts': `import { test } from '@playwright/test';
      test('skip', () => test.skip());
      test('failure', () => { test.fail(); throw Error('xfail'); });
    `,
  });
  assert.equal(dynamic.exitCode, 0);
  expectTestHelper(dynamic)('skip', 'skipped', 'skipped', ['skip']);
  expectTestHelper(dynamic)('failure', 'failed', 'expected', ['fail']);
  const focus = await runInlineTest(info, {
    'a.spec.ts': `import { test, expect } from '@playwright/test';
      test.describe.only('outer', () => {
        test.skip('disabled', () => {});
        test('excluded', () => { throw Error('unreachable'); });
        test.only('focused', () => console.log('%% ran'));
      });
    `,
  });
  assert.equal(focus.exitCode, 0, focus.output);
  assert.equal(focus.passed, 1);
  assert.equal(focus.skipped, 0);
  assert.deepEqual(focus.outputLines, ['ran']);
  assert.deepEqual(focus.report.suites[0].suites[0].specs.map(s => s.title), ['focused']);
  const checkFocus = expectTestHelper(focus);
  checkFocus('disabled', 'skipped', 'skipped', ['skip']);
  assert.throws(() => checkFocus('disabled', 'skipped', 'skipped', ['fixme']));
  assert.throws(() => checkFocus('excluded', 'skipped', 'skipped', ['skip']));
  assert.throws(() => checkFocus('missing', 'passed', 'expected', []));
  const teardown = await runInlineTest(info, {
    'a.spec.ts': `import { test } from '@playwright/test';
      test('body passes', () => {});
      test.afterAll(() => { throw Error('afterAll failure'); });
    `,
  });
  assert.equal(teardown.exitCode, 1);
  assert.equal(teardown.failed, 1);
  assert.match(teardown.results[0].error.message, /afterAll failure/);
  const retry = await runInlineTest(info, {
    'a.spec.ts': `import { test, expect } from '@playwright/test';
      test('retry', ({}, info) => expect(info.retry).toBe(1));
      test.fail('unexpected pass', () => {});
    `,
  }, { retries: 1 });
  assert.equal(retry.exitCode, 1);
  assert.equal(retry.flaky, 1);
  assert.equal(retry.failed, 1);
  assert.deepEqual(retry.results.map(result => result.retry), [0, 1, 0, 1]);
  assert.deepEqual(retry.results.map(result => result.workerIndex), [0, 1, 1, 2]);
  assert.ok(retry.results.every(result => result.parallelIndex === 0));
  const options = await runInlineTest(info, {
    'playwright.config.ts': `export default { use: { prefix: 'project' } };`,
    'a.spec.ts': `
      import { test as base, expect, mergeTests } from '@playwright/test';
      const common = base.extend({
        prefix: ['default', { option: true }],
        state: [async ({}, use) => {
          await use({ count: 0 });
          console.log('%% worker closed');
        }, { scope: 'worker' }],
      });
      const left = common.extend({ label: ({prefix}, use) => use(prefix + '!') });
      const right = common.extend({ number: 42 });
      const test = mergeTests(left, right);
      test.use({prefix:'outer'});
      test('override', ({state, label, number}) => {
        expect(++state.count).toBe(1);
        expect(label).toBe('outer!');
        expect(number).toBe(42);
      });
      test.describe(() => {
        test.use({prefix:undefined});
        test('reset', ({state, label}) => {
          expect(++state.count).toBe(2);
          expect(label).toBe('project!');
        });
      });
    `,
  });
  assert.equal(options.exitCode, 0, options.output);
  assert.deepEqual(options.outputLines, ['worker closed']);
  unlinkSync(join(dir, 'playwright.config.ts'));
  const bad = await runInlineTest(info, { 'a.spec.ts': `throw Error('load failed')` });
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.passed, 0);
  assert.match(bad.output, /load failed/);
  const fixtures = new FixtureRunner();
  const { runTSC, deleteFile, nodeVersion } = await fixtures.resolveFor(test._pool, ['runTSC', 'deleteFile', 'nodeVersion'], { info });
  try {
    assert.equal([nodeVersion.major, nodeVersion.minor, nodeVersion.patch].join('.'), process.versions.node);
    await deleteFile('a.spec.ts');
    const good = await runTSC({ 'types.ts': `
      import { test, mergeTests } from '@playwright/test';
      const combined = mergeTests(test.extend<{ name: string }>({name:'a'}), test.extend<{ id: number }>({id:42}));
      combined('valid', ({name, id}) => {
        name.toUpperCase();
        id.toFixed();
        // @ts-expect-error a numeric fixture has no toUpperCase method
        id.toUpperCase();
      });
    ` });
    assert.equal(good.exitCode, 0, good.output);
    const invalid = await runTSC({ 'types.ts': `import { test } from '@playwright/test'; test(123, () => {});` });
    assert.notEqual(invalid.exitCode, 0);
    assert.match(invalid.output, /TS2345/);
  } finally {
    assert.deepEqual(await fixtures.teardownScope('test'), []);
    assert.deepEqual(await fixtures.teardownScope('worker'), []);
  }
  console.log('Inline discovery, hooks, expected failure, skip, retry and isolation checks passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
