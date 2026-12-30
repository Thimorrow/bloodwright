import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { expect } from '../expect.js';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' content writes survive page overrides, late loads and new documents', {
    skip: !process.env[name.toUpperCase()], timeout:45000,
  }, async t => {
    const held = Promise.withResolvers();
    const server = createServer((req, res) => {
      if (req.url === '/held') return held.resolve();
      res.writeHead(200, {'content-type':'text/html'}).end('<title>initial</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage({baseURL});
    const messages = [];
    page.on('console', message => messages.push(message.text()));
    const utility = source => page.mainFrame().evaluateExpression(null, source, {world:'utility'});
    await page.goto('/first');
    await utility('globalThis.utilityValue = 41');
    assert.equal(await page.evaluate(() => 'utilityValue' in globalThis), false);
    await page.evaluate(() => {
      document.close = () => { throw Error('should not run a site override'); };
      console.debug = () => {};
    });
    const source = '<!doctype html><title>ok</title><p>💡 "quoted"</p><script>console.log("user log")</script>';
    await page.setContent(source);
    assert.equal(await page.title(), 'ok');
    assert.equal(await page.textContent('p'), '💡 "quoted"');
    assert.equal(await utility('utilityValue + 1'), 42);
    assert.ok(messages.includes('user log'));

    const waiting = page.setContent('<img src="' + baseURL + '/held">', {timeout:300}).catch(e => e);
    await held.promise;
    assert.ok((await waiting) instanceof engines.errors.TimeoutError);
    await page.setContent('<title>recovered</title>', {timeout:3000});
    assert.equal(await page.title(), 'recovered');
    await page.goto('/second');
    assert.equal(await utility('globalThis.utilityValue'), undefined);
    await page.setContent('<!doctype html><script>console.debug("__blood_content_user")</script>');
    assert.ok(messages.includes('__blood_content_user'));
    assert.equal(messages.filter(message => message.startsWith('__blood_content_')).length, 1);
    assert.equal((await page.consoleMessages({filter:'all'})).filter(m => m.text().startsWith('__blood_content_')).length, 1);
  });
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' role and visibility checks ignore main-world ownerDocument and checkVisibility overrides', {
    skip: !process.env[name.toUpperCase()], timeout:45000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();

    await page.setContent('<div id=app><button onclick="window.clicked=(window.clicked||0)+1">Go</button></div>');
    await page.evaluate(() =>
      Object.defineProperty(document.querySelector('#app'), 'ownerDocument', { value: {} }));
    const button = page.getByRole('button', { name: 'Go' });
    await expect(button).toBeVisible({ timeout: 2000 });
    assert.equal(await button.isVisible(), true);
    assert.equal(await button.count(), 1);
    await button.waitFor({ timeout: 2000 });
    const handle = await button.elementHandle();
    assert.equal(await handle.isVisible(), true);
    assert.equal(await handle.evaluate(el => el.parentElement.ownerDocument.defaultView), undefined);
    await handle.dispose();
    await button.click({ timeout: 2000 });
    assert.equal(await page.evaluate(() => window.clicked), 1);

    await page.setContent('<button onclick="window.clicked2=(window.clicked2||0)+1">Go</button>');
    await page.evaluate(() => { Element.prototype.checkVisibility = () => false; });
    const hiddenOverrideButton = page.getByRole('button', { name: 'Go' });
    await expect(hiddenOverrideButton).toBeVisible({ timeout: 2000 });
    assert.equal(await hiddenOverrideButton.isVisible(), true);
    await hiddenOverrideButton.waitFor({ timeout: 2000 });
    const handle2 = await hiddenOverrideButton.elementHandle();
    assert.equal(await handle2.isVisible(), true);
    await handle2.dispose();
    await hiddenOverrideButton.click({ timeout: 2000 });
    assert.equal(await page.evaluate(() => window.clicked2), 1);
    assert.equal(await page.evaluate(() => document.querySelector('button').checkVisibility()), false);
    const snap = await page.snapshot();
    assert.ok(snap.elements.some(el => el.role === 'button' && el.name === 'Go'));
  });
}
