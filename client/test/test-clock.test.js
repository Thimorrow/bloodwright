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
