import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  collectFailedTests,
  findAffectedTestFiles,
  initialWatchOptions,
  parseWatchKeys,
  runWatchLoop,
} from './reference-watch.mjs';

function createHarness(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-watch-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stdin = new EventEmitter();
  stdin.isTTY = false;
  stdin.resume = () => {};
  let output = '';
  const waiters = new Set();
  const wake = () => {
    for (const waiter of waiters) {
      if (output.includes(waiter.text)) {
        waiters.delete(waiter);
        waiter.resolve();
      }
    }
  };
  const stdout = {
    write(chunk) {
      output += chunk;
      wake();
    },
  };
  const runs = [];
  let watcherCallback = null;
  let watcherClosed = false;
  const watcherFactory = (_dir, _options, cb) => {
    watcherCallback = cb;
    return {
      on() {},
      close() { watcherClosed = true; },
    };
  };
  let teardownCalled = 0;
  const loopPromise = runWatchLoop({
    cwd: dir,
    rootDir: dir,
    initialOptions: opts.initialOptions,
    projectNames: opts.projectNames ?? [],
    listTestFiles: opts.listTestFiles ?? (async () => []),
    runTests: opts.runTests ?? (async req => {
      runs.push(req);
      return { exitCode: 0, rawOutput: 'ok\n', report: { suites: [] } };
    }),
    runGlobalSetup: opts.runGlobalSetup,
    runGlobalTeardown: opts.runGlobalTeardown ?? (async () => { teardownCalled++; }),
    stdin,
    stdout,
    debounceMs: 10,
    watcherFactory,
  });
  return {
    dir,
    runs,
    loopPromise,
    get output() { return output; },
    get teardownCalled() { return teardownCalled; },
    get watcherClosed() { return watcherClosed; },
    clearOutput() { output = ''; },
    send(text) { stdin.emit('data', text); },
    emitChange(relPath) { watcherCallback?.('change', relPath); },
    waitFor(text, timeoutMs = 2000) {
      if (output.includes(text)) return Promise.resolve();
      return new Promise((done, fail) => {
        const waiter = { text, resolve: () => { clearTimeout(timer); done(); } };
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          fail(Error(`Timed out waiting for "${text}". Output:\n${output}`));
        }, timeoutMs);
        waiters.add(waiter);
      });
    },
  };
}

test('parseWatchKeys normalizes CRLF, escape sequences, and control keys', () => {
  assert.deepEqual(parseWatchKeys('\r\n'), [{ name: 'return', text: '\r' }]);
  assert.deepEqual(parseWatchKeys('\x1B'), [{ name: 'escape', text: '\x1B' }]);
  assert.deepEqual(parseWatchKeys('\x03'), [{ name: 'interrupt', ctrl: true, text: '\x03' }]);
  assert.deepEqual(parseWatchKeys('\x1B[A\x1B[B '), [
    { name: 'up', text: '\x1B[A' },
    { name: 'down', text: '\x1B[B' },
    { name: 'space', text: ' ' },
  ]);
  assert.deepEqual(parseWatchKeys('AfPrQh'), [
    { name: 'a', text: 'A' },
    { name: 'f', text: 'f' },
    { name: 'p', text: 'P' },
    { name: 'r', text: 'r' },
    { name: 'q', text: 'Q' },
    { name: 'h', text: 'h' },
  ]);
});

test('initialWatchOptions extracts projects, grep, and positional file filters', () => {
  assert.deepEqual(
    initialWatchOptions({ project: 'foo', grep: 'smoke' }, ['--project=bar', 'a.test.ts', '--', 'ignored.ts']),
    { projects: ['foo', 'bar'], files: ['a.test.ts'], grep: 'smoke' },
  );
  assert.deepEqual(
    initialWatchOptions({}, ['-g', 'login', 'b.spec.ts']),
    { projects: undefined, files: ['b.spec.ts'], grep: 'login' },
  );
});

test('findAffectedTestFiles follows CJS and ESM relative imports and ignores unrelated files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-watch-deps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const helper = join(dir, 'helper.ts');
  const unrelated = join(dir, 'unrelated.ts');
  const aTest = join(dir, 'a.test.ts');
  const bTest = join(dir, 'b.test.ts');
  const cTest = join(dir, 'c.test.ts');
  writeFileSync(helper, 'export const x = 1;\n');
  writeFileSync(unrelated, 'export const y = 2;\n');
  writeFileSync(aTest, 'export const a = 1;\n');
  writeFileSync(bTest, "import './helper';\n");
  writeFileSync(cTest, "import './helper.js';\n");
  const tests = [aTest, bTest, cTest];
  assert.deepEqual(findAffectedTestFiles(new Set([helper]), tests, dir), [bTest, cTest]);
  assert.deepEqual(findAffectedTestFiles(new Set([unrelated]), tests, dir), []);
  assert.deepEqual(findAffectedTestFiles(new Set([aTest]), tests, dir), [aTest]);
});

test('collectFailedTests extracts failing spec files and test ids', () => {
  const failed = collectFailedTests({
    report: {
      suites: [
        {
          specs: [
            { file: 'a.test.ts', tests: [{ id: 'id-a', status: 'expected', results: [{ status: 'passed' }] }] },
            { file: 'c.test.ts', tests: [{ id: 'id-c', status: 'unexpected', results: [{ status: 'failed' }] }] },
          ],
          suites: [
            {
              specs: [
                { file: 'd.test.ts', tests: [{ id: 'id-d', status: 'flaky', results: [{ status: 'failed' }, { status: 'passed' }] }] },
              ],
            },
          ],
        },
      ],
    },
  });
  assert.deepEqual(failed, { files: ['c.test.ts', 'd.test.ts'], testIds: ['id-c', 'id-d'] });
});

test('idle startup does not run tests, h prints help, q quits and runs teardown', async t => {
  const h = createHarness(t);
  await h.waitFor('Waiting for file changes.');
  assert.equal(h.runs.length, 0);
  h.send('h');
  await h.waitFor('to quit');
  h.send('q');
  const res = await h.loopPromise;
  assert.equal(res.exitCode, 0);
  assert.equal(h.teardownCalled, 1);
  assert.equal(h.watcherClosed, true);
});

test('enter, a, r, and f execute expected commands and strip HTML open hint', async t => {
  const h = createHarness(t, {
    runTests: async req => {
      h.runs.push(req);
      if (req.targetFiles?.includes('c.test.ts')) {
        return { exitCode: 1, rawOutput: 'c.test.ts:3:7 › fails\n', report: { suites: [{ specs: [{ file: 'c.test.ts', tests: [{ id: 'c1', status: 'unexpected', results: [{ status: 'failed' }] }] }] }] } };
      }
      return {
        exitCode: 1,
        rawOutput: 'a.test.ts:3:7 › passes\nc.test.ts:3:7 › fails\n\nTo open last HTML report run:\n  npx playwright show-report\n',
        report: {
          suites: [{
            specs: [
              { file: 'a.test.ts', tests: [{ id: 'a1', status: 'expected', results: [{ status: 'passed' }] }] },
              { file: 'c.test.ts', tests: [{ id: 'c1', status: 'unexpected', results: [{ status: 'failed' }] }] },
            ],
          }],
        },
      };
    },
  });
  await h.waitFor('Waiting for file changes.');
  h.clearOutput();
  h.send('\r\n');
  await h.waitFor('npx playwright test #1');
  await h.waitFor('Waiting for file changes.');
  assert.doesNotMatch(h.output, /To open last HTML report run:/);

  h.clearOutput();
  h.send('f');
  await h.waitFor('npx playwright test (running failed tests) #2');
  await h.waitFor('Waiting for file changes.');
  assert.deepEqual(h.runs[1].targetFiles, ['c.test.ts']);

  h.clearOutput();
  h.send('r');
  await h.waitFor('npx playwright test (re-running tests) #3');
  await h.waitFor('Waiting for file changes.');
  assert.deepEqual(h.runs[2].targetFiles, ['c.test.ts']);

  h.clearOutput();
  h.send('a');
  await h.waitFor('npx playwright test #4');
  await h.waitFor('Waiting for file changes.');
  assert.equal(h.runs[3].targetFiles, undefined);

  h.send('q');
  await h.loopPromise;
});

test('p, g/t, and c interactive filters update watch options', async t => {
  const h = createHarness(t, {
    initialOptions: { projects: ['foo'] },
    projectNames: ['foo', 'bar'],
  });
  await h.waitFor('Waiting for file changes.');

  h.clearOutput();
  h.send('p');
  await h.waitFor('Input filename pattern (regex)');
  h.send('a.test b.test\r\n');
  await h.waitFor('npx playwright test --project foo a.test b.test #1');
  await h.waitFor('Waiting for file changes.');
  assert.deepEqual(h.runs[0].files, ['a.test', 'b.test']);

  h.clearOutput();
  h.send('g');
  await h.waitFor('Input test name pattern (regex)');
  h.send('title 2\r\n');
  await h.waitFor('npx playwright test --project foo --grep title 2 a.test b.test #2');
  await h.waitFor('Waiting for file changes.');
  assert.equal(h.runs[1].grep, 'title 2');

  h.clearOutput();
  h.send('c');
  await h.waitFor('Select projects');
  await h.waitFor('foo');
  await h.waitFor('bar');
  h.send(' ');
  h.send('\r\n');
  await h.waitFor('npx playwright test --project foo --grep title 2 a.test b.test #3');
  await h.waitFor('Waiting for file changes.');
  assert.deepEqual(h.runs[2].projects, ['foo']);

  h.send('q');
  await h.loopPromise;
});

test('file changes trigger only affected tests, ignore non-tests, and support buffer mode', async t => {
  let harness;
  let aTest, bTest, helper, unrelated;
  harness = createHarness(t, {
    listTestFiles: async () => [aTest, bTest],
  });
  aTest = resolve(harness.dir, 'a.test.ts');
  bTest = resolve(harness.dir, 'b.test.ts');
  helper = resolve(harness.dir, 'helper.ts');
  unrelated = resolve(harness.dir, 'unrelated.ts');
  writeFileSync(aTest, 'export const a = 1;\n');
  writeFileSync(bTest, "import './helper';\n");
  writeFileSync(helper, 'export const h = 1;\n');
  writeFileSync(unrelated, 'export const u = 1;\n');

  await harness.waitFor('Waiting for file changes.');
  harness.clearOutput();
  harness.emitChange('unrelated.ts');
  await new Promise(r => setTimeout(r, 60));
  assert.equal(harness.runs.length, 0);

  harness.emitChange('helper.ts');
  await harness.waitFor('(files changed) #1');
  await harness.waitFor('Waiting for file changes.');
  assert.deepEqual(harness.runs[0].targetFiles, [bTest]);

  // Repeat last changed run on R.
  harness.clearOutput();
  harness.send('r');
  await harness.waitFor('(re-running tests) #2');
  await harness.waitFor('Waiting for file changes.');
  assert.deepEqual(harness.runs[1].targetFiles, [bTest]);

  // Toggle buffer mode on B.
  harness.clearOutput();
  harness.send('b');
  await harness.waitFor('Waiting for file changes. Press q to quit');
  harness.clearOutput();
  harness.emitChange('a.test.ts');
  await harness.waitFor('1 test file changed:');
  await harness.waitFor('a.test.ts');
  harness.clearOutput();
  harness.emitChange('b.test.ts');
  await harness.waitFor('2 test files changed:');
  assert.equal(harness.runs.length, 2);

  harness.clearOutput();
  harness.send('\r\n');
  await harness.waitFor('(files changed) #3');
  await harness.waitFor('Waiting for file changes.');
  assert.deepEqual(harness.runs[2].targetFiles.sort(), [aTest, bTest].sort());

  harness.send('q');
  await harness.loopPromise;
});

test('escape aborts an active test run and reports interrupted', async t => {
  const h = createHarness(t, {
    runTests: async req => {
      h.runs.push(req);
      await new Promise((_resolve, reject) => {
        req.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true });
      });
    },
  });
  await h.waitFor('Waiting for file changes.');
  h.clearOutput();
  h.send('\r\n');
  await h.waitFor('npx playwright test #1');
  h.send('\x1B');
  await h.waitFor('1 interrupted');
  await h.waitFor('Waiting for file changes.');
  h.send('q');
  await h.loopPromise;
});
