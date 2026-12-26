import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installEvents } from '../events.js';

test('once dispatch preserves the target and cannot fire twice during nested emit', () => {
  const page = {};
  installEvents(page);
  const calls = [];
  function record(value) {
    assert.equal(this, page);
    calls.push(value);
  }
  page.once('console', () => page._emit('console', 'nested'));
  page.once('console', record);
  assert.equal(page.listenerCount('console', record), 1);
  assert.equal(page.listeners('console')[1], record);
  page._emit('console', 'outer');
  assert.deepEqual(calls, ['nested']);
  assert.equal(page.listenerCount('console'), 0);
});

test('listener errors reach the target once and dispatch continues', async () => {
  const page = {};
  installEvents(page);
  const seen = [];
  const done = Promise.withResolvers();
  page.on('error', function(value) {
    assert.equal(this, page);
    seen.push(value);
    if (seen.length === 3) done.resolve();
  });
  const first = Error('synchronous');
  page.on('console', () => { throw first; });
  let reads = 0;
  page.on('console', () => ({
    get then() {
      ++reads;
      return (_, reject) => reject('async');
    },
  }));
  page.on('console', () => seen.push('next'));
  page._emit('console');
  assert.deepEqual(seen, [first, 'next']);
  await done.promise;
  assert.equal(reads, 1);
  assert.deepEqual(seen, [first, 'next', 'async']);
  await page.removeAllListeners('error');
  page.prependOnceListener('console', () => { throw first; });
  assert.throws(() => page._emit('console'), first);
});

test('wait drains every dispatch, even if a previous dispatch failed', async () => {
  const page = {};
  installEvents(page);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  page.on('console', gate => gate.promise);
  page._emit('console', first);
  page._emit('console', second);
  const waiting = page.removeAllListeners('console', {behavior:'wait'});
  assert.equal(page.listenerCount('console'), 0);
  let settled = false;
  const check = assert.rejects(waiting, /first/).then(() => { settled = true; });
  first.reject(Error('first'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  second.resolve();
  await check;
});

test('ignoreErrors only applies to work removed by that call', async () => {
  const page = {};
  installEvents(page);
  const old = Promise.withResolvers();
  const errors = [];
  page.on('error', error => errors.push(error));
  page.once('console', () => old.promise);
  page._emit('console');
  await page.removeAllListeners('console', {behavior:'ignoreErrors'});
  page.once('console', async () => { throw Error('new'); });
  page._emit('console');
  const waiting = page.removeAllListeners('console', {behavior:'wait'});
  old.reject(Error('old'));
  await assert.rejects(waiting, /new/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
});
