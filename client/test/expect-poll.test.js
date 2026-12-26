import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { expect, withSoftAssertions } from '../expect.js';
import { mergeExpects, runWithTestContext, test as fixture } from '../test.js';

test('mergeExpects preserves matcher chains, resolves conflicts and isolates defaults', async () => {
  const first = expect.configure({message:'private'}).extend({
    toBeOdd: value => ({pass:value % 2 === 1}),
    toMatchFlag: value => ({pass:value === false}),
  });
  const second = expect.extend({
    toMatchFlag: value => ({pass:value === true}),
    toMatchAsync: async (value, wanted) => ({pass:value === wanted}),
  });
  const combined = mergeExpects(first, second);
  combined(3).toBeOdd();
  combined(4).not.toBeOdd();
  combined(true).toMatchFlag();
  await combined(42).toMatchAsync(42);
  first(false).toMatchFlag();
  assert.throws(() => combined(1).toBe(2), error => !error.message.includes('private'));
  assert.throws(() => second(3).toBeOdd());
  assert.throws(() => expect(3).toBeOdd());
});

test('test.expect is shared, including on extended tests', () => {
  assert.equal(fixture.expect, expect);
  assert.equal(fixture.extend({ flag: true }).expect, expect);
});

test('poll retries only matcher failures, preserving predicate rejections', async () => {
  let probes = 0;
  const reason = new Error('predicate error');
  await assert.rejects(expect.poll(() => {
    ++probes;
    throw reason;
  }, { intervals: [0] }).toBe(1), error => error === reason);
  assert.equal(probes, 1);
  await expect.poll(() => ++probes === 2 ? undefined : 'yes', { intervals: [0] }).toContain('yes');
  assert.equal(probes, 3);
  assert.throws(() => expect.poll(7), /only function/);
  assert.throws(() => expect.poll(() => null).toBeVisible(), /does not support/);
});

test('poll interrupts a pending predicate and never probes past its deadline', async () => {
  await assert.rejects(expect.poll(() => new Promise(() => {}), {timeout: 30}).toBe(0), /Timeout 30ms/);
  const intervals = Object.freeze([0, 10000]);
  let probes = 0;
  await assert.rejects(expect.poll(() => ++probes, {timeout: 500, intervals}).toBe(3), /Received: 2/);
  assert.equal(probes, 2);
  probes = 0;
  await expect(() => expect(++probes).toBe(1)).not.toPass({timeout: 500, intervals});
  assert.equal(probes, 2);
  await assert.rejects(expect(() => {}).not.toPass({timeout: 100, intervals: [200]}), /Timeout 100ms/);
});

test('soft errors are immediately visible, and late polls stop on scope exit', async () => {
  const info = { errors: [], project: {}, _startedAt: Date.now(), timeout: 5000 };
  let probes = 0;
  await assert.rejects(runWithTestContext({info}, () => withSoftAssertions(async () => {
    expect.soft(1, {message:'first'}).toBe(0);
    await expect.soft.poll(() => 2, {message:'second', timeout: 100, intervals:[200]}).toBe(0);
    assert.equal(info.errors.length, 2);
    assert.equal(info.errors[0], info.error);
    assert.match(info.errors[0].message, /first/);
    assert.match(info.errors[1].message, /second/);
    void expect.poll(() => ++probes, {intervals:[10]}).toBe(20);
  })), error => error instanceof AggregateError && error.errors.length === 2);
  await sleep(50);
  assert.equal(probes, 1);
});

test('assertion diagnostics show cycles and functions without calling object getters', () => {
  const object = {fn() {}, get unsafe() { throw Error('getter called'); }};
  object.parent = object;
  assert.throws(() => expect(1).toEqual(object), error => {
    assert.match(error.message, /"fn": \[Function fn\]/);
    assert.match(error.message, /"unsafe": \[Accessor\]/);
    assert.match(error.message, /"parent": \[Circular\]/);
    return true;
  });
});
