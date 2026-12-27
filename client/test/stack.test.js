import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeStack, TimeoutError } from '../errors.js';
import { installEvents } from '../events.js';
import { expect } from '../expect.js';
import { diagnostics } from '../diagnostics.mjs';

test('Windows stacks decode only file locations and retain frame coordinates', () => {
  const url = 'file:///C:/Users/Test%20User/%23suite.spec.ts';
  const file = String.raw`C:\Users\Test User\#suite.spec.ts`;
  const stack = location => [
    'Error: failed at ' + url + ':1:2',
    '    at async ' + location + ':3:4',
    '    at Object.test (' + location + ':5:6)',
    '    at http://localhost/test.js:1:2',
    '    at file:///C:/bad%2Fname.ts:1:2',
    '    at file:///C:/bad%0Aname.ts:1:2',
    '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n');
  assert.equal(nativeStack(stack(url), true), stack(file));
  assert.equal(nativeStack(stack(url), false), stack(url));
});

test('event timeouts and matcher failures point at the calling module', async () => {
  const caller = process.platform === 'win32' ? import.meta.filename : import.meta.url;
  const page = {_context:{}, _timeout:1};
  installEvents(page);
  for (const wait of [() => page.waitForEvent('request'), () => page.waitForResponse(() => false)]) {
    await assert.rejects(wait(), error => {
      assert.ok(error instanceof TimeoutError);
      assert.ok(error.stack.split('\n')[1].includes(caller), error.stack);
      return true;
    });
  }
  const locator = {toString: () => "locator('input')", _assert: () => assert.fail()};
  await assert.rejects(expect(locator).toBeVisible({signal:AbortSignal.abort()}), error => {
    const frames = error.stack.split('\n').filter(line => line.trim().startsWith('at '));
    assert.equal(frames.length, 1);
    assert.ok(frames[0].includes(caller), error.stack);
    return true;
  });
});

test('diagnostics retain the user frame and snippet from a loaded ESM file', () => {
  const file = import.meta.filename;
  const report = diagnostics(new Map([[file, 'first\nsecond']]), import.meta.dirname);
  const error = new Error('test');
  error.stack = 'Error: test\n    at fn (' + import.meta.url + ':2:3)';
  const result = report.serialize(error);
  assert.deepEqual(result.location, {file, line:2, column:3});
  assert.match(result.snippet, /> 2 \| second/);
  assert.ok(result.stack.includes(process.platform === 'win32' ? file : import.meta.url));
});
