import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { expect } from '../expect.js';
import { errors, chromium, firefox, webkit } from '../index.js';

const fixture = `<!doctype html>
  <aside hidden><button id="dismiss">Dismiss</button></aside>
  <input id="text"><input type="checkbox" id="check">
  <button id="target">Target</button>
  <script>
    window.inputs = [];
    for (const type of ['click', 'input'])
      document.addEventListener(type, event => inputs.push([event.type, event.target.id, event.isTrusted]));
    dismiss.onclick = () => {
      dismiss.parentElement.hidden = true;
      text.disabled = check.disabled = false;
    };
  </script>`;

for (const engine of [chromium, firefox, webkit]) {
  const name = engine.name();
  test(name + ' native locator action handlers', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const server = createServer((_, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end(fixture);
    });
    server.listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await engine.launch();
    t.after(() => browser.close());

    await t.test('checks during fill retries and before a trusted check', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      const trigger = page.getByRole('button', {name:'Dismiss'});
      let handled = 0;
      await page.addLocatorHandler(trigger, async locator => {
        assert.equal(locator, trigger);
        handled++;
        await expect(locator).toBeVisible();
        await locator.click();
      }, {times:2});

      await page.evaluate(() => { text.disabled = true; });
      const filling = page.locator('#text').fill('new value');
      await page.evaluate(() => { dismiss.parentElement.hidden = false; });
      await filling;
      await page.evaluate(() => {
        check.disabled = true;
        dismiss.parentElement.hidden = false;
      });
      await page.locator('#check').check();
      assert.equal(await page.locator('#text').inputValue(), 'new value');
      assert.equal(await page.locator('#check').isChecked(), true);
      assert.equal(handled, 2);

      await page.evaluate(() => { dismiss.parentElement.hidden = false; });
      await page.locator('#target').click();
      assert.equal(await trigger.isVisible(), true);
      assert.deepEqual(await page.evaluate(() => inputs), [
        ['click', 'dismiss', true], ['input', 'text', true],
        ['click', 'dismiss', true], ['click', 'check', true], ['input', 'check', true],
        ['click', 'target', true],
      ]);
    });

    await t.test('honors force, noWaitAfter, and removal by an equivalent locator', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      await page.evaluate(() => { dismiss.parentElement.hidden = false; });
      let handled = 0;
      await page.addLocatorHandler(page.locator('#dismiss'), () => handled++, {noWaitAfter:true});
      await page.locator('#target').click({force:true});
      await page.locator('#text').fill('forced', {force:true});
      await page.locator('#check').check({force:true});
      assert.equal(handled, 0);
      await page.locator('#target').click();
      assert.equal(handled, 1);
      assert.equal(await page.locator('#dismiss').isVisible(), true);
      await page.removeLocatorHandler(page.locator('#dismiss'));
      await page.locator('#target').click();
      assert.equal(handled, 1);
    });

    await t.test('rechecks before each attempt and shares limits across actions and assertions', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      await page.evaluate(() => { check.disabled = true; });
      let calls = 0;
      const body = page.locator('body');
      await page.addLocatorHandler(body, () => assert.fail('times:0'), {times:0});
      await page.addLocatorHandler(body, async () => {
        ++calls;
        await expect(body).toBeVisible();
        if (calls === 2) await page.evaluate(() => { check.disabled = false; });
        if (calls === 4) await page.evaluate(() => { target.textContent = 'Ready'; });
      }, {noWaitAfter:true, times:4});
      await page.check('#check');
      assert.equal(calls, 2);
      await expect(page.locator('#target')).toHaveText('Ready');
      await page.fill('#text', 'done');
      assert.equal(calls, 4);
      assert.deepEqual(await page.evaluate(() => inputs), [
        ['click', 'check', true], ['input', 'check', true], ['input', 'text', true],
      ]);
    });

    await t.test('a handler can abort an assertion and nested calls do not trigger another handler', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      const controller = new AbortController();
      const target = page.locator('#target');
      const calls = [];
      await page.addLocatorHandler(page.locator('body'), async () => {
        calls.push('body');
        await target.click();
        controller.abort(Error('stop assertion'));
      }, {times:1});
      await page.addLocatorHandler(target, () => calls.push('target'), {noWaitAfter:true});
      await assert.rejects(expect(target).toBeVisible({signal:controller.signal, timeout:0}), error => {
        assert.equal(error.matcherResult.name, 'toBeVisible');
        assert.match(error.message, /operation was aborted: stop assertion/);
        return true;
      });
      assert.deepEqual(calls, ['body']);
      await expect(target).toBeVisible();
      assert.deepEqual(calls, ['body', 'target']);
    });

    await t.test('keeps alternate scroll alignments when a handler is registered', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.setContent(`<!doctype html><style>
        body {margin:0} header {position:fixed; inset:0 0 60px} div {height:2000px}
        </style><header></header><div></div>
        <button onclick="window.trusted=event.isTrusted">go</button><div></div>`);
      await page.addLocatorHandler(page.locator('aside'), () => assert.fail('missing trigger'));
      await page.locator('button').click({timeout:2000});
      assert.equal(await page.evaluate(() => window.trusted), true);
    });

    await t.test('a callback error rejects the action and releases the handler guard', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      await page.evaluate(() => { dismiss.parentElement.hidden = false; });
      const trigger = page.locator('#dismiss');
      const failure = Error('handler failed');
      let handled = 0;
      await page.addLocatorHandler(trigger, async locator => {
        if (++handled === 1) throw failure;
        await locator.click();
      });
      const target = page.locator('#target');
      await assert.rejects(target.click(), error => error === failure);
      assert.deepEqual(await page.evaluate(() => inputs), []);
      await target.click();
      assert.equal(handled, 2);
      assert.deepEqual(await page.evaluate(() => inputs), [
        ['click', 'dismiss', true], ['click', 'target', true],
      ]);
    });

    await t.test('keeps a timed-out callback active until it settles', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      const trigger = page.locator('#dismiss');
      let handled = 0;
      const release = Promise.withResolvers();
      const finished = Promise.withResolvers();
      await page.addLocatorHandler(trigger, async locator => {
        handled++;
        await release.promise;
        await locator.click();
        finished.resolve();
      });
      await page.evaluate(() => {
        text.disabled = true;
        dismiss.parentElement.hidden = false;
      });
      const field = page.locator('#text');
      await assert.rejects(field.fill('first', {timeout:300}), error => {
        assert.ok(error instanceof errors.TimeoutError);
        assert.match(error.message, /Timeout 300ms exceeded/);
        assert.match(error.message, /intercepting action to run the handler/);
        return true;
      });
      await assert.rejects(field.fill('second', {timeout:100}), /Timeout 100ms exceeded/);
      assert.equal(handled, 1);
      release.resolve();
      await finished.promise;
      await field.fill('third');
      assert.equal(await field.inputValue(), 'third');
    });

    await t.test('the default hidden wait uses the initiating timeout', async t => {
      const page = await browser.newPage();
      t.after(() => page.close());
      await page.goto(url);
      await page.evaluate(() => { dismiss.parentElement.hidden = false; });
      let handled = 0;
      await page.addLocatorHandler(page.locator('#dismiss'), () => handled++, {times:1});
      await assert.rejects(page.locator('#target').click({timeout:250}), error => {
        assert.ok(error instanceof errors.TimeoutError);
        assert.match(error.message, /waiting for locator\('#dismiss'\) to be hidden/);
        return true;
      });
      assert.equal(handled, 1);
      assert.deepEqual(await page.evaluate(() => inputs), []);
      await page.locator('#target').click();
    });
  });
}
