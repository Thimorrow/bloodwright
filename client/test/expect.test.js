import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expect, mergeExpects, withSoftAssertions } from '../expect.js';

test('matcherResult is attached on toBe and toEqual failures', () => {
  const actual = { a: 1 };
  const expected = { a: 2 };
  try {
    expect(actual).toBe(expected);
    assert.fail('expected throw');
  } catch (error) {
    assert.equal(error.matcherResult.name, 'toBe');
    assert.equal(error.matcherResult.actual, actual);
    assert.equal(error.matcherResult.expected, expected);
    assert.equal(error.matcherResult.pass, false);
  }
  try {
    expect(actual).toEqual(expected);
    assert.fail('expected throw');
  } catch (error) {
    assert.equal(error.matcherResult.name, 'toEqual');
    assert.equal(error.matcherResult.actual, actual);
    assert.equal(error.matcherResult.expected, expected);
  }
});

test('equal siblings can share a reference on just one side of the comparison', () => {
  const item = { n: 1 };
  expect([item, item]).toEqual([{n:1}, {n:1}]);
  expect([{n:1}, {n:1}]).toStrictEqual([item, item]);
  expect([item, item]).not.toEqual([{n:1}, {n:2}]);
  expect(new Set([{n:1}, {n:2}])).toEqual(new Set([{n:2}, {n:1}]));
});

test('toEqual checks symbol keys on arrays and distinguishes cyclic topologies', () => {
  const sym = Symbol('test');
  const a1 = []; a1[sym] = 3;
  const a2 = []; a2[sym] = 4;
  const e = []; e[sym] = 3;
  expect(a1).toEqual(e);
  expect(a2).not.toEqual(e);

  const sameA = {}; sameA.x = sameA;
  const sameB = {}; sameB.x = sameB;
  expect(sameA).toEqual(sameB);
  expect(sameB).toEqual(sameA);

  const diffA = {}; diffA.x = { y: diffA };
  const diffB = {}; const bx = {}; diffB.x = bx; bx.y = bx;
  expect(diffA).not.toEqual(diffB);
  expect(diffB).not.toEqual(diffA);

  expect(new Set([1, 2])).toMatchObject(new Set([1, 2]));
  expect(new Set([1, 2])).not.toMatchObject(new Set([2]));
});

test('toMatch rejects non-string actual and non-string/RegExp expected', () => {
  for (const actual of [1, {}, [], true, /foo/i, () => {}, undefined]) {
    assert.throws(() => expect(actual).toMatch('foo'));
    assert.throws(() => expect(actual).not.toMatch('foo'));
  }
  for (const expected of [1, {}, [], true, () => {}, undefined]) {
    assert.throws(() => expect('foo').toMatch(expected));
    assert.throws(() => expect('foo').not.toMatch(expected));
  }
});

test('toThrow matches plain objects with message and cause', () => {
  class CustomError extends Error {}
  expect(() => { throw new CustomError('apple'); }).toThrow({ message: 'apple' });
  expect(() => { throw new CustomError('banana'); }).not.toThrow({ message: 'apple' });
  const cause = new Error('cause');
  const err = new Error('message', { cause });
  expect(() => { throw err; }).toThrow({ message: 'message', cause });
});

test('asymmetric matcher validation and arrayOf', () => {
  assert.throws(
    () => expect.any(),
    /any\(\) expects to be passed a constructor function\. Please pass one or use anything\(\) to match any object\./,
  );
  assert.throws(
    () => expect.objectContaining(1337),
    /You must provide an object to ObjectContaining, not 'number'\./,
  );
  assert.throws(() => expect.closeTo('a'), /Expected is not a Number/);

  expect([1]).toEqual(expect.arrayOf(1));
  expect([1, 1, 1]).toEqual(expect.arrayOf(1));
  expect([{ a: 1 }, { a: 1 }]).toEqual(expect.arrayOf({ a: 1 }));
  expect(['a', 'b', 'c']).toEqual(expect.arrayOf(expect.any(String)));
  expect([2]).not.toEqual(expect.arrayOf(1));
  expect([1, 2]).not.toEqual(expect.arrayOf(1));
  expect('not an array').not.toEqual(expect.arrayOf(1));
  expect({}).not.toEqual(expect.arrayOf(1));
  expect([1, 2]).not.toEqual(expect.arrayOf(expect.any(String)));
});

test('toHaveRole rejects RegExp with exact message and toBeChecked rejects conflicting flags', async () => {
  const fakeLocator = { toString: () => "locator('div')", async _assert() {} };
  await assert.rejects(
    () => expect(fakeLocator).toHaveRole(/button|checkbox/),
    { message: '"role" argument in toHaveRole must be a string' },
  );
  await assert.rejects(
    () => expect(fakeLocator).toBeChecked({ indeterminate: true, checked: false }),
    /Can't assert indeterminate and checked at the same time/,
  );
});

test('toBeOK validates APIResponse and includes response text only for text content types', async () => {
  await assert.rejects(
    () => expect({}).toBeOK(),
    /toBeOK can be only used with APIResponse object/,
  );
  await assert.rejects(
    () => expect(Promise.resolve({})).toBeOK(),
    /toBeOK can be only used with APIResponse object/,
  );
  const makeResp = (status, statusText, headers, body) => ({
    ok: () => status >= 200 && status <= 299,
    status: () => status,
    statusText: () => statusText,
    url: () => 'http://127.0.0.1/test',
    headers: () => headers,
    text: async () => body,
  });
  await expect(makeResp(200, 'OK', {}, '')).toBeOK();
  await expect(makeResp(404, 'Not Found', {}, '')).not.toBeOK();

  const textErr = await expect(makeResp(404, 'Not Found', { 'content-type': 'text/plain' }, 'Text error')).toBeOK().catch(e => e);
  assert.match(textErr.message, /expect\(response\)\.toBeOK\(\) failed/);
  assert.match(textErr.message, /→ GET http:\/\/127\.0\.0\.1\/test/);
  assert.match(textErr.message, /← 404 Not Found/);
  assert.match(textErr.message, /Response text:\nText error/);

  const noTypeErr = await expect(makeResp(404, 'Not Found', {}, 'Hidden body')).toBeOK().catch(e => e);
  assert.match(noTypeErr.message, /← 404 Not Found/);
  assert.doesNotMatch(noTypeErr.message, /Hidden body/);

  const imgErr = await expect(makeResp(404, 'Not Found', { 'content-type': 'image/bmp' }, 'Binary')).toBeOK().catch(e => e);
  assert.doesNotMatch(imgErr.message, /Binary/);
});

test('browserMatcher cooperates with retry slices and passes instant timeouts directly', async () => {
  const calls = [];
  let ready = false;
  const locator = {
    toString: () => "locator('#x')",
    async _assert(spec) {
      calls.push(spec);
      if (ready) return;
      if (spec.sliceMs) throw new Error('__blood_expect_retry__:{"ok":false,"found":true}');
      throw new Error('final failure');
    },
  };
  await Promise.all([
    expect(locator).toBeVisible({ timeout: 500 }),
    new Promise(r => setTimeout(() => { ready = true; r(); }, 40)),
  ]);
  assert.ok(calls.length >= 2);
  assert.equal(calls[0].sliceMs, 80);

  calls.length = 0;
  ready = false;
  await assert.rejects(() => expect(locator).toBeVisible({ timeout: 1 }), /final failure/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sliceMs, undefined);
});

test('long browser assertions release the driver between individual observations', async () => {
  const calls = [];
  const locator = {
    toString: () => "locator('#late')",
    async _assert(spec) {
      calls.push(spec);
      if (calls.length < 3) throw new Error('__blood_expect_retry__:{"ok":false,"found":false}');
    },
  };
  await expect(locator).toBeVisible({timeout:5000});
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.retryInClient && call.totalTimeout === 5000));
  assert.ok(calls[2].timeout < calls[0].timeout);
});

test('withSoftAssertions aggregates failures', async () => {
  await assert.rejects(
    () => withSoftAssertions(async () => {
      expect.soft(1).toBe(2);
      expect.soft(3).toBe(4);
    }),
    err => err instanceof AggregateError && err.errors.length === 2,
  );
});

test('browser assertions validate class types and report pre-aborted checks before dispatch', async () => {
  const locator = {toString: () => "locator('input')", _assert: () => assert.fail('unexpected driver call')};
  assert.throws(() => expect(locator).toContainClass(/button/), /cannot be a RegExp/);
  assert.throws(() => expect(locator).toContainClass(['a', /button/]), /cannot contain RegExp/);
  const signal = AbortSignal.abort(new Error('cancelled'));
  await assert.rejects(expect(locator).toBeVisible({signal}), error => {
    assert.equal(error.name, 'Error');
    assert.match(error.message, /The assertion was aborted: cancelled/);
    assert.equal(error.matcherResult.expected, 'visible');
    assert.deepEqual(error.matcherResult.log, []);
    return true;
  });
});

test('custom matcher messages run only when the assertion fails', async () => {
  let messages = 0;
  const assertion = expect.extend({
    toBeReady: value => ({pass:value, message:() => { ++messages; return 'not ready'; }}),
    async toBeReadyLater(value) { return {pass:value, message:() => { ++messages; return 'not yet'; }}; },
  });
  assertion(true).toBeReady();
  await assertion(false).not.toBeReadyLater();
  assert.equal(messages, 0);
  assert.throws(() => assertion(false).toBeReady(), /not ready/);
  await assert.rejects(assertion(true).not.toBeReadyLater(), /not yet/);
  assert.equal(messages, 2);
});

test('extend() registers asymmetric matchers without replacing built-ins', () => {
  const extended = expect.extend({
    isEvenNumber: value => ({pass:value % 2 === 0, message:() => 'odd'}),
    toBe: () => ({pass:true, message:() => ''}),
  });
  extended({a:2}).toEqual({a:extended.isEvenNumber()});
  expect({a:3}).toEqual({a:expect.not.isEvenNumber()});
  extended(1).toBe(2);
  assert.throws(() => expect(1).toBe(2));
});

test('a missing property equals undefined, also for asymmetric matchers', () => {
  const extended = expect.extend({isMissing: value => ({pass:value === undefined, message:() => ''})});
  extended({a:1}).toEqual({a:1, b:extended.isMissing()});
  assert.throws(() => expect({a:1}).toEqual({a:1, b:expect.anything()}));
  assert.throws(() => expect({}).toEqual({constructor:Object}));
});

test('failed structures are shown as a diff with matcher names', () => {
  assert.throws(() => expect({a:'x'}).toEqual({a:expect.any(Number)}), error =>
    error.message.includes('-   "a": Any<Number>,\n+   "a": "x",'));
  assert.throws(() => expect([1, '2']).toEqual(expect.arrayOf(Number)), /ArrayOf Any<Number>/);
});

test('matcher headers and promise failures use Playwright wording', async () => {
  assert.throws(() => expect(false).toBeTruthy(), /toBeTruthy\(\)\n\nReceived: false/);
  await assert.rejects(expect(Promise.resolve(1)).rejects.toThrow(),
    /rejects\.toThrow\(\)\n\nReceived promise resolved instead of rejected\nResolved to value: 1/);
  await assert.rejects(expect(Promise.reject(Error('no'))).resolves.not.toBe(1),
    /resolves\.not\.toBe\(\)\n\nReceived promise rejected instead of resolved\nRejected to value: \[Error: no\]/);
  await assert.rejects(async () => expect(1).resolves.toBe(1), /must be a promise/);
});

test('custom matchers see the timeout and reject equals()', () => {
  const extended = expect.extend({
    toSeeTimeout(_, value) { return {pass:this.timeout === value, message:() => String(this.timeout)}; },
    toCompare() { this.equals(1, 1); },
  });
  extended.configure({timeout:1234})(null).toSeeTimeout(1234);
  assert.throws(() => extended(null).toCompare(), /not compatible with Playwright/);
});

test('toEqual failure header includes deep equality comment', () => {
  assert.throws(
    () => expect(2, 'one plus one should be two!').toEqual(3),
    error => error.message === [
      'one plus one should be two!',
      '',
      'expect(received).toEqual(expected) // deep equality',
      '',
      'Expected: 3',
      'Received: 2',
    ].join('\n'),
  );
});

test('expect.getState exposes matcher state including configured timeout', () => {
  const configured = expect.configure({ timeout: 2200 });
  const state = configured.getState();
  assert.equal(state.isNot, false);
  assert.equal(state.promise, '');
  assert.equal(state.timeout, 2200);
  assert.equal(typeof state.utils.matcherHint, 'function');
  assert.equal(typeof state.utils.printExpected, 'function');
  assert.equal(typeof state.utils.printReceived, 'function');
  assert.throws(() => state.equals(1, 1), /not compatible with Playwright/);
});

test('mergeExpects preserves builtin matcher overrides without mutating base expect', async () => {
  const calls = [];
  const baseLocator = { toString: () => "locator('h1')", async _assert() { calls.push('base'); } };
  const expect1 = expect.extend({
    async toBeVisible(locator) {
      await expect(locator).toBeVisible();
      calls.push('merged');
      return { pass: true, message: () => '' };
    },
  });
  const merged = mergeExpects(expect1);
  await merged(baseLocator).toBeVisible();
  await expect(baseLocator).toBeVisible();
  assert.deepEqual(calls, ['base', 'merged', 'base']);
});

test('numeric ordering and toBeCloseTo matchers reject non-numeric values', () => {
  for (const matcher of ['toBeGreaterThan', 'toBeGreaterThanOrEqual', 'toBeLessThan', 'toBeLessThanOrEqual']) {
    for (const invalid of [null, undefined, '500', true, {}, []]) {
      assert.throws(() => expect(invalid)[matcher](600), /received value must be a number or bigint/);
      assert.throws(() => expect(invalid).not[matcher](600), /received value must be a number or bigint/);
      assert.throws(() => expect(500)[matcher](invalid), /expected value must be a number or bigint/);
      assert.throws(() => expect(500).not[matcher](invalid), /expected value must be a number or bigint/);
    }
  }
  expect(500).toBeLessThanOrEqual(600);
  expect(500n).toBeLessThanOrEqual(600n);
  expect(500n).toBeLessThan(600);
  expect(600).toBeGreaterThanOrEqual(500n);
  assert.throws(() => expect(601).toBeLessThanOrEqual(600));

  for (const invalid of [null, undefined, '500', 500n, {}]) {
    assert.throws(() => expect(invalid).toBeCloseTo(500), /received value must be a number/);
    assert.throws(() => expect(invalid).not.toBeCloseTo(500), /received value must be a number/);
    assert.throws(() => expect(500).toBeCloseTo(invalid), /expected value must be a number/);
  }
  expect(0.1 + 0.2).toBeCloseTo(0.3);
  expect('500').not.toEqual(expect.closeTo(500));
});
