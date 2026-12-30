import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CallbackClock } from '../test-clock.js';

test('a teardown ending just after its deadline finishes before the clock returns', async () => {
  const clock = new CallbackClock({timeout:50, project:{timeout:50}});
  clock.startCleanup();
  let finished = false;
  await assert.rejects(clock.fixture({name:'late', scope:'test'})('teardown', async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    finished = true;
  }), /Tearing down "late" exceeded the test timeout of 50ms/);
  assert.equal(finished, true);
});

test('a teardown that replaces the global timer still reports its timeout', {timeout:2000}, async t => {
  const native = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = native; });
  const clock = new CallbackClock({timeout:20, project:{timeout:20}});
  clock.startCleanup();
  await assert.rejects(clock.fixture({name:'fake', scope:'test'})('teardown', () => {
    globalThis.setTimeout = () => {};
    return new Promise(() => {});
  }), /Tearing down "fake" exceeded the test timeout of 20ms/);
});

test('cleanup announces its own deadline once, even without teardown hooks', () => {
  for (const [timeout, project, expected] of [[100, 500, 500], [500, 100, 500], [0, 500, 0], [100, 0, 0]]) {
    const updates = [];
    const clock = new CallbackClock({timeout, project:{timeout:project}}, ms => updates.push(ms));
    clock.startCleanup();
    clock.startCleanup();
    assert.deepEqual(updates, [expected]);
  }
});
