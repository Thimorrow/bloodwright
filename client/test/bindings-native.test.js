import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip: !process.env[name.toUpperCase()], timeout: 30000};
  test(name + ' context registrations cover existing tabs, new tabs and popups and can be removed', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const first = await context.newPage();
    const outside = await browser.newPage();
    const seen = [];
    const binding = await context.exposeBinding('add', ({page, frame}, a, b) => {
      seen.push([page, frame]);
      return a + b;
    });
    const script = await context.addInitScript(({double}) => {
      window.double = double;
    }, {double: n => n * 2}, {exposeFunctions:true});
    await assert.rejects(first.exposeFunction('add', () => 0), /registered in the browser context/);
    assert.equal(await outside.evaluate(() => typeof window.add), 'undefined');
    const second = await context.newPage();
    const [popup] = await Promise.all([first.waitForEvent('popup'), first.evaluate(() => window.open('about:blank'))]);
    for (const page of [first, second, popup]) {
      assert.equal(await page.evaluate(() => window.add(20,22)), 42);
      assert.equal(seen.at(-1)[0], page);
      assert.equal(seen.at(-1)[1], page.mainFrame());
    }
    assert.equal(await popup.evaluate(() => window.double(21)), 42);
    await first.evaluate(() => { window.saved = window.add; });
    await Promise.all([binding.dispose(), binding.dispose(), script.dispose()]);
    await assert.rejects(first.evaluate(() => window.saved(1,2)), /disposed/);
    await second.goto('about:blank');
    for (const page of [second, popup, await context.newPage()])
      assert.equal(await page.evaluate(() => typeof window.add), 'undefined');
    assert.equal(await second.evaluate(() => typeof window.double), 'undefined');
    assert.equal(seen.length, 3);
  });

  test(name + ' evaluation callbacks preserve argument types and locator strictness', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<button>yes</button><button>no</button><iframe></iframe>');
    assert.equal(await page.evaluate(n => n + 1, 41, {exposeFunctions:false}), 42);
    await assert.rejects(page.mainFrame().evaluate(n => n, 41, []), /Too many arguments/);
    const callbacks = {echo: async data => data};
    const expose = {exposeFunctions:true};
    const first = page.locator('button').first();
    await assert.rejects(first.evaluate(() => 0, callbacks), /serialize/);
    const payload = await first.evaluate((node, {echo}) => echo({
      name: node.textContent, stamp: new Date(500), amount: 123n, negativeZero: -0,
    }), callbacks, expose);
    assert.deepEqual(payload, {name:'yes', stamp:new Date(500), amount:123n, negativeZero:-0});
    await assert.rejects(page.locator('button').evaluate(() => 0, callbacks, expose), /strict mode violation/);
    const child = page.frames()[1];
    const handle = await child.evaluateHandle(async ({echo}) => ({n:await echo(21)}), callbacks, expose);
    assert.equal(await handle.evaluate((obj, fn) => fn(obj.n), n => n * 2, expose), 42);
    await handle.dispose();
  });
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' an evaluation keeps its result when a binding closes the page right after it', {
    skip:!process.env[name.toUpperCase()], timeout:60000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    for (let i = 0; i < 25; i++) {
      // A page with its own context closes through the context.
      const page = i % 2 ? await context.newPage() : await browser.newPage();
      const closed = page.waitForEvent('close');
      await page.exposeFunction('leave', () => page.close());
      assert.equal(await page.evaluate(i => { setTimeout(() => window.leave(), 0); return i; }, i), i);
      await closed;
      await assert.rejects(page.evaluate('1 + 1'), /Target page, context or browser has been closed/);
    }
    const page = await context.newPage();
    const pending = assert.rejects(page.evaluate(() => new Promise(() => {})), /Target page, context or browser has been closed/);
    await page.close();
    await pending;
  });
}

test('Chromium sends plain records with the binding notification and preserves richer values', {
  skip:!process.env.CHROMIUM, timeout:10000,
}, async t => {
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<p>ready</p>'}));
  const seen = [], messages = [];
  const receive = page._takeBindingCalls;
  page._takeBindingCalls = event => {
    messages.push(event.payload);
    return receive(event);
  };
  await page.exposeFunction('save', data => seen.push(data));
  await page.goto('http://127.0.0.1:24911/start');
  await page.evaluate(async () => {
    const shared = {amount:5n};
    await window.save({first:shared, second:shared, missing:undefined, value:-0});
    await window.save({id:42, items:[{name:'one'}]});
  });
  assert.equal(messages[0], '');
  assert.deepEqual(JSON.parse(messages[1]).args, [seen[1]]);
  assert.equal(seen[0].first, seen[0].second);
  assert.equal(seen[0].first.amount, 5n);
  assert.ok(Object.hasOwn(seen[0], 'missing'));
  assert.ok(Object.is(seen[0].value, -0));
  assert.deepEqual(seen[1], {id:42, items:[{name:'one'}]});
});
