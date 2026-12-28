import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ElementHandle, JSHandle, installHandles, parseResult, serializeArgument } from '../handles.js';
import * as engines from '../index.js';

test('serialization round-trips primitives, special numbers, dates, regex, URL, bigint', () => {
  const cases = [
    undefined,
    null,
    true,
    false,
    0,
    42,
    -3.14159,
    'hello\n"world"\\🐝\u2028\u2029',
    '',
    0n,
    123456789012345678901234567890n,
    -987654321098765432109876543210n,
    new Date('2026-05-01T12:34:56.789Z'),
    new RegExp('foo\\d+bar', 'gimsu'),
    new URL('https://example.org:8443/path?a=1#frag'),
  ];
  for (const input of cases) {
    const round = parseResult(JSON.parse(JSON.stringify(serializeArgument(input))));
    assert.deepEqual(round, input);
  }

  assert.ok(Number.isNaN(parseResult(JSON.parse(JSON.stringify(serializeArgument(NaN))))));
  assert.equal(parseResult(JSON.parse(JSON.stringify(serializeArgument(Infinity)))), Infinity);
  assert.equal(parseResult(JSON.parse(JSON.stringify(serializeArgument(-Infinity)))), -Infinity);
  assert.ok(Object.is(parseResult(JSON.parse(JSON.stringify(serializeArgument(-0)))), -0));
  assert.ok(Object.is(parseResult(JSON.parse(JSON.stringify(serializeArgument(0)))), 0));

  const badDate = parseResult(JSON.parse(JSON.stringify(serializeArgument(new Date(NaN)))));
  assert.ok(badDate instanceof Date);
  assert.ok(Number.isNaN(badDate.getTime()));
});

test('serialization handles cyclic graphs, shared refs, __proto__, and tag-like objects safely', () => {
  const obj = { name: 'root', undef: undefined };
  obj.self = obj;
  obj.arr = [obj];
  obj.arr.push(obj.arr);
  const shared = { x: 1 };
  obj.s1 = shared;
  obj.s2 = shared;

  const decoded = parseResult(JSON.parse(JSON.stringify(serializeArgument(obj))));
  assert.equal(decoded.name, 'root');
  assert.ok('undef' in decoded);
  assert.equal(decoded.undef, undefined);
  assert.equal(decoded.self, decoded);
  assert.equal(decoded.arr[0], decoded);
  assert.equal(decoded.arr[1], decoded.arr);
  assert.equal(decoded.s1, decoded.s2);

  const protoObj = JSON.parse('{"__proto__":{"polluted":true},"h":"fake","v":"NaN"}');
  const decodedProto = parseResult(JSON.parse(JSON.stringify(serializeArgument(protoObj))));
  assert.equal(Object.getPrototypeOf(decodedProto), Object.prototype);
  assert.ok(Object.prototype.hasOwnProperty.call(decodedProto, '__proto__'));
  assert.deepEqual(decodedProto.__proto__, { polluted: true });
  assert.equal(decodedProto.h, 'fake');
  assert.equal(decodedProto.v, 'NaN');
  assert.equal(({}).polluted, undefined);
});

test('serialization round-trips errors and typed arrays including aligned subarrays', () => {
  const err = new TypeError('bad input');
  const cause = new RangeError('out of bounds');
  cause.cause = err;
  err.cause = cause;
  const decodedErr = parseResult(JSON.parse(JSON.stringify(serializeArgument(err))));
  assert.ok(decodedErr instanceof TypeError);
  assert.equal(decodedErr.name, 'TypeError');
  assert.equal(decodedErr.message, 'bad input');
  assert.equal(decodedErr.stack, err.stack);
  assert.ok(decodedErr.cause instanceof RangeError);
  assert.equal(decodedErr.cause.cause, decodedErr);

  const custom = new Error('boom');
  custom.name = 'CustomError';
  const decodedCustom = parseResult(JSON.parse(JSON.stringify(serializeArgument(custom))));
  assert.ok(decodedCustom instanceof Error);
  assert.equal(decodedCustom.name, 'CustomError');
  assert.equal(decodedCustom.message, 'boom');

  const agg = new AggregateError([new Error('e1'), new SyntaxError('e2')], 'many');
  const decodedAgg = parseResult(JSON.parse(JSON.stringify(serializeArgument(agg))));
  assert.ok(decodedAgg instanceof AggregateError);
  assert.equal(decodedAgg.message, 'many');
  assert.equal(decodedAgg.errors.length, 2);
  assert.ok(decodedAgg.errors[1] instanceof SyntaxError);

  const arrays = [
    new Int8Array([-128, 0, 127]),
    new Uint8Array([0, 128, 255]),
    new Uint8Array(0),
    new Uint8ClampedArray([0, 127, 255]),
    new Int16Array([-32768, 32767]),
    new Uint16Array([0, 65535]),
    new Int32Array([-2147483648, 2147483647]),
    new Uint32Array([0, 4294967295]),
    new Float32Array([1.5, -2.25, NaN]),
    new Float64Array([Math.PI, -Infinity, -0]),
    new BigInt64Array([-9223372036854775808n, 9223372036854775807n]),
    new BigUint64Array([0n, 18446744073709551615n]),
  ];
  for (const input of arrays) {
    const round = parseResult(JSON.parse(JSON.stringify(serializeArgument(input))));
    assert.equal(round.constructor.name, input.constructor.name);
    assert.equal(round.length, input.length);
    for (let i = 0; i < input.length; i++) {
      assert.ok(Object.is(round[i], input[i]), `${input.constructor.name}[${i}]`);
    }
  }

  const bigBacking = new BigInt64Array([10n, 20n, 30n, 40n]);
  const sub = bigBacking.subarray(1, 3);
  const decodedSub = parseResult(JSON.parse(JSON.stringify(serializeArgument(sub))));
  assert.ok(decodedSub instanceof BigInt64Array);
  assert.deepEqual([...decodedSub], [20n, 30n]);

  const rawBuf = Buffer.from([1, 2, 3, 4]).subarray(1, 3);
  const decodedBuf = parseResult(JSON.parse(JSON.stringify(serializeArgument(rawBuf))));
  assert.ok(decodedBuf instanceof Uint8Array);
  assert.deepEqual([...decodedBuf], [2, 3]);

  const dv = new DataView(new Uint8Array([0, 0x01, 0x02, 0x03, 0x04]).buffer, 1, 2);
  const decodedDv = parseResult(JSON.parse(JSON.stringify(serializeArgument(dv))));
  assert.ok(decodedDv instanceof DataView);
  assert.equal(decodedDv.byteLength, 2);
  assert.equal(decodedDv.getUint16(0), 0x0102);

  const ab = new Uint8Array([9, 8, 7]).buffer;
  const decodedAb = parseResult(JSON.parse(JSON.stringify(serializeArgument(ab))));
  assert.ok(decodedAb instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(decodedAb)], [9, 8, 7]);
});

test('installHandles validates ownership, disposal, and request framing with mock driver', async () => {
  const calls = [];
  const makeMock = () => {
    let closed = false;
    const page = { isClosed: () => closed, close: () => { closed = true; } };
    const req = async (method, selector, value) => {
      calls.push([method, selector, value]);
      if (method === 'handle.evaluateHandle') {
        return JSON.stringify({ ok: true, handle: { id: 'h:d1:1', isElement: false, preview: 'JSHandle@object' } });
      }
      if (method === 'handle.elementHandle') {
        if (selector === '.none') return JSON.stringify({ ok: true, handle: null });
        return JSON.stringify({ ok: true, handle: { id: 'h:d1:2', isElement: true, tagName: 'div', preview: 'JSHandle@node' } });
      }
      if (method === 'handle.evaluate') {
        return JSON.stringify({ ok: true, value: { v: 'undefined' } });
      }
      if (method === 'handle.dispose') {
        return JSON.stringify({ ok: true, disposed: true });
      }
      if (method === 'handle.getProperties') {
        return JSON.stringify({
          ok: true,
          properties: [['a', { id: 'h:d1:3', isElement: false, preview: 'JSHandle@1' }]],
        });
      }
      return JSON.stringify({ ok: true, value: 123 });
    };
    return installHandles(page, req);
  };

  const p1 = makeMock();
  const p2 = makeMock();
  const h1 = await p1.evaluateHandle(() => ({ a: 1 }));
  assert.ok(h1 instanceof JSHandle);
  assert.equal(h1.asElement(), null);
  assert.equal(h1.toString(), 'JSHandle@object');

  const el = await p1.$('div');
  assert.ok(el instanceof ElementHandle);
  assert.equal(el.asElement(), el);
  assert.equal(await p1.$('.none'), null);

  await assert.rejects(() => p2.evaluate(x => x, { nested: h1 }), /same|context they were created/i);
  await assert.rejects(() => p1.evaluate({}), TypeError);
  await assert.rejects(() => h1.getProperty(42), TypeError);

  const props = await h1.getProperties();
  assert.ok(props instanceof Map);
  assert.equal(props.get('a').toString(), 'JSHandle@1');

  await h1.dispose();
  await h1.dispose(); // idempotent
  await assert.rejects(() => h1.jsonValue(), /disposed/);
  await assert.rejects(() => p1.evaluate(x => x, h1), /disposed/);

  // Closing the page makes dispose() a safe no-op.
  p1.close();
  await el.dispose();

  const disposeCalls = calls.filter(([m]) => m === 'handle.dispose');
  assert.equal(disposeCalls.length, 1);
  assert.deepEqual(JSON.parse(disposeCalls[0][2]), { id: 'h:d1:1' });
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(`${name} handles, serialization, locator evaluate, disposal, and isolation`, {
    skip: !process.env[name.toUpperCase()],
    timeout: 30000,
  }, async () => {
    const browser = await engines[name].launch();
    try {
      const ctx1 = await browser.newContext();
      const page = await ctx1.newPage();
      await page.setContent(`
        <div id="app" data-role="root">
          <span class="item" data-id="1">First</span>
          <span class="item" data-id="2">Second</span>
        </div>
        <label><input id="cb" type="checkbox" checked> Check</label>
        <input id="txt" type="text" value="hello">
        <button id="disabled-btn" disabled>Nope</button>
      `);

      // Snapshot globals to verify no bookkeeping leaks to page JS.
      const globalsBefore = await page.evaluate(() => Object.getOwnPropertyNames(globalThis).sort());

      // Expression string, zero-arg arguments.length, async, method shorthand.
      assert.equal(await page.evaluate('1 + 2'), 3);
      assert.equal(await page.evaluate(function() { return arguments.length; }), 0);
      assert.equal(await page.evaluate(async () => await Promise.resolve('async-ok')), 'async-ok');
      const shorthand = { run(x) { return x * 2; } }.run;
      assert.equal(await page.evaluate(shorthand, 21), 42);

      // Full value round-trip through real browser.
      const payload = {
        u: undefined,
        n: null,
        nan: NaN,
        inf: Infinity,
        ninf: -Infinity,
        nz: -0,
        pz: 0,
        bi: 123456789012345678901234567890n,
        d: new Date('2026-07-15T08:09:10.123Z'),
        bd: new Date(NaN),
        re: /abc\d+/gi,
        url: new URL('https://example.org/x?y=1#z'),
        i8: new Int8Array([-5, 0, 5]),
        u8: new Uint8Array([1, 2, 255]),
        f64: new Float64Array([1.25, -Infinity, -0]),
        bi64: new BigInt64Array([-9007199254740993n, 9007199254740993n]).subarray(0, 2),
        dv: new DataView(new Uint8Array([0, 0xca, 0xfe, 0]).buffer, 1, 2),
        ab: new Uint8Array([7, 8, 9]).buffer,
        buf: Buffer.from([10, 20, 30]).subarray(1, 3),
        fakeHandle: { h: 'h:d1:1', v: 'NaN' },
      };
      payload.self = payload;
      payload.arr = [payload, undefined, { nested: true }];
      const shared = { ok: true };
      payload.s1 = shared;
      payload.s2 = shared;

      const echoed = await page.evaluate(val => val, payload);
      assert.ok('u' in echoed && echoed.u === undefined);
      assert.equal(echoed.n, null);
      assert.ok(Number.isNaN(echoed.nan));
      assert.equal(echoed.inf, Infinity);
      assert.equal(echoed.ninf, -Infinity);
      assert.ok(Object.is(echoed.nz, -0));
      assert.ok(Object.is(echoed.pz, 0));
      assert.equal(echoed.bi, 123456789012345678901234567890n);
      assert.deepEqual(echoed.d, payload.d);
      assert.ok(echoed.bd instanceof Date && Number.isNaN(echoed.bd.getTime()));
      assert.deepEqual(echoed.re, payload.re);
      assert.equal(echoed.url.href, payload.url.href);
      assert.deepEqual([...echoed.i8], [-5, 0, 5]);
      assert.deepEqual([...echoed.u8], [1, 2, 255]);
      assert.ok(Object.is(echoed.f64[2], -0));
      assert.deepEqual([...echoed.bi64], [-9007199254740993n, 9007199254740993n]);
      assert.equal(echoed.dv.getUint16(0), 0xcafe);
      assert.deepEqual([...new Uint8Array(echoed.ab)], [7, 8, 9]);
      assert.deepEqual([...echoed.buf], [20, 30]);
      assert.deepEqual(echoed.fakeHandle, { h: 'h:d1:1', v: 'NaN' });
      assert.equal(echoed.self, echoed);
      assert.equal(echoed.arr[0], echoed);
      assert.equal(echoed.arr[1], undefined);
      assert.equal(echoed.s1, echoed.s2);

      // Error round-trip (returned and thrown).
      const returnedErr = await page.evaluate(() => {
        const e = new RangeError('bad range');
        const c = new Error('root cause');
        e.cause = c;
        return e;
      });
      assert.ok(returnedErr instanceof RangeError);
      assert.equal(returnedErr.message, 'bad range');
      assert.ok(returnedErr.cause instanceof Error);
      assert.equal(returnedErr.cause.message, 'root cause');

      await assert.rejects(
        () => page.evaluate(() => { throw new TypeError('exploded'); }),
        err => err instanceof TypeError && err.message === 'exploded'
      );
      await assert.rejects(
        () => page.evaluate(() => { throw 'raw string error'; }),
        err => err instanceof Error && err.message === 'raw string error' && err.value === 'raw string error'
      );
      await assert.rejects(
        () => page.evaluate(async () => { throw new Error('async boom'); }),
        err => err instanceof Error && err.message === 'async boom'
      );

      // JSHandle & ElementHandle operations.
      const objHandle = await page.evaluateHandle(() => ({ count: 7, get doubled() { return this.count * 2; } }));
      assert.equal(objHandle.asElement(), null);
      assert.equal(await objHandle.evaluate((o, delta) => o.count + delta, 3), 10);
      const countHandle = await objHandle.getProperty('count');
      assert.equal(await countHandle.jsonValue(), 7);
      const props = await objHandle.getProperties();
      assert.equal(await props.get('doubled').jsonValue(), 14);
      for (const h of props.values()) await h.dispose();

      // Nested handles passed in arguments (including cyclic arg).
      const numHandle = await page.evaluateHandle(() => 40);
      const argGraph = { n: numHandle, list: [objHandle] };
      argGraph.self = argGraph;
      assert.equal(await page.evaluate(g => g.n + g.list[0].count + (g.self === g ? 1 : 0), argGraph), 48);

      // Locator evaluate / evaluateAll / evaluateHandle / elementHandle(s).
      const appHandle = await page.locator('#app').elementHandle();
      assert.ok(appHandle instanceof ElementHandle);
      assert.equal(appHandle.asElement(), appHandle);
      assert.equal(await appHandle.getAttribute('data-role'), 'root');
      assert.equal(await appHandle.isVisible(), true);
      assert.equal(await appHandle.isHidden(), false);
      const box = await appHandle.boundingBox();
      assert.ok(box && box.width > 0 && box.height > 0);

      const items = await appHandle.$$('.item');
      assert.equal(items.length, 2);
      assert.equal(await items[0].textContent(), 'First');
      assert.equal(await items[1].innerText(), 'Second');
      assert.equal(await appHandle.$eval('.item', el => el.dataset.id), '1');
      assert.deepEqual(await appHandle.$$eval('.item', els => els.map(el => el.textContent)), ['First', 'Second']);
      assert.equal(await appHandle.$('.missing'), null);

      const cbHandle = await page.$('#cb');
      assert.equal(await cbHandle.isChecked(), true);
      const txtHandle = await page.$('#txt');
      assert.equal(await txtHandle.inputValue(), 'hello');
      assert.equal(await txtHandle.isEditable(), true);
      const disabledHandle = await page.$('#disabled-btn');
      assert.equal(await disabledHandle.isDisabled(), true);
      assert.equal(await disabledHandle.isEnabled(), false);

      assert.equal(await page._locatorEvaluate('#txt', (el, s) => el.value + s, '!'), 'hello!');
      assert.deepEqual(
        await page._locatorEvaluateAll('.item', (els, prefix) => els.map(e => prefix + e.textContent), '#'),
        ['#First', '#Second']
      );
      const locHandle = await page._locatorEvaluateHandle('#app', el => el.children.length);
      assert.equal(await locHandle.jsonValue(), 2);

      // ElementHandle waiting and strict mode violation.
      await assert.rejects(() => page.locator('.item').elementHandle({ timeout: -1 }), TypeError);
      await assert.rejects(() => page.locator('.item').elementHandle({ timeout: 100 }), /strict mode violation/i);
      await assert.rejects(() => page.locator('.never-there').elementHandle({ timeout: 80 }), /Timeout 80ms exceeded/);
      await page.evaluate(() => {
        setTimeout(() => {
          const el = document.createElement('p');
          el.id = 'late';
          el.textContent = 'arrived';
          document.body.append(el);
        }, 40);
      });
      const lateHandle = await page.locator('#late').elementHandle({ timeout: 1000 });
      assert.equal(await lateHandle.textContent(), 'arrived');

      // Host objects, DOMRect, document vs ElementHandle, null-prototype objects, and invalid CSS.
      assert.equal(await page.evaluate(() => document.body), 'ref: <Node>');
      assert.equal(await page.evaluate(() => window), 'ref: <Window>');
      const rect = await page._locatorEvaluate('#app', el => el.getBoundingClientRect());
      assert.equal(typeof rect.width, 'number');
      assert.ok(rect.width > 0);
      const docHandle = await page.evaluateHandle(() => document);
      assert.equal(docHandle.asElement(), docHandle);
      await docHandle.dispose();
      const nullProto = await page.evaluate(() => Object.assign(Object.create(null), { k: 'v' }));
      assert.deepEqual(nullProto, { k: 'v' });
      await assert.rejects(() => page.$('['), err => err instanceof SyntaxError);

      // Verify no new globals were introduced.
      const globalsAfter = await page.evaluate(() => Object.getOwnPropertyNames(globalThis).sort());
      assert.deepEqual(globalsAfter, globalsBefore);

      // Verify same-document navigation keeps handles valid.
      await page.evaluate(() => history.pushState({}, '', '#same-doc'));
      assert.equal(await lateHandle.textContent(), 'arrived');

      // Cross-page & cross-context handle rejection (both client check and raw Blood check).
      const ctx2 = await browser.newContext();
      const page2 = await ctx2.newPage();
      await page2.setContent('<p>other</p>');
      await assert.rejects(() => page2.evaluate(h => h, lateHandle), /context they were created/i);
      await ctx2.close();

      // Explicit disposal.
      await lateHandle.dispose();
      await lateHandle.dispose();
      await assert.rejects(() => lateHandle.textContent(), /disposed/);

      // Navigation invalidates old handles with NO aliasing.
      const beforeNav = await page.evaluateHandle(() => ({ sentinel: 'old-doc' }));
      await page.goto('data:text/html,<h1>New Doc</h1>');
      const afterNav = await page.evaluateHandle(() => ({ sentinel: 'new-doc' }));
      assert.equal(await afterNav.evaluate(o => o.sentinel), 'new-doc');
      await assert.rejects(() => beforeNav.jsonValue(), /disposed|different document/i);
      await assert.rejects(() => page.evaluate(o => o, beforeNav), /disposed|different document/i);
      await beforeNav.dispose(); // safe after navigation
      await afterNav.dispose();

      // Dispose all remaining handles explicitly.
      await page._releaseAllHandles();
      await assert.rejects(() => numHandle.jsonValue(), /disposed|different document/i);
      await ctx1.close();
    } finally {
      await browser.close();
    }
  });
}
