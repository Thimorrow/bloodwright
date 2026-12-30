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

  test(name + ' strict handle queries reject multiple matches in utility world', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<button>One</button><button>Two</button><iframe srcdoc="<button>A</button><button>B</button>"></iframe>');
    await assert.rejects(page.$('button', { strict: true }), /strict mode violation/);
    await assert.rejects(page.mainFrame().$('button', { strict: true }), /strict mode violation/);
    const child = page.frames()[1];
    await assert.rejects(child.$('button', { strict: true }), /strict mode violation/);
    const first = await child.$('button', { strict: false });
    assert.equal(await first.textContent(), 'A');
    await first.dispose();
  });

  test(name + ' aria-ref works across main-world operations, composed selectors and iframe realms', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(
      '<button id="main" onclick="window.mainHits=(window.mainHits||0)+1"><span>Main</span></button>' +
      '<iframe srcdoc="<script>window.frameTag=\'inner-realm\'</script><button id=\'inner\'>Inner</button>"></iframe>'
    );
    await page.evaluate(() => {
      document.querySelector('#main').customProp = { answer: 42 };
      window.frameTag = 'outer-realm';
    });
    const ai = await page.ariaSnapshot({ mode: 'ai' });
    const mainRef = ai.match(/button "Main"[^\n]*\[ref=(e\d+)\]/)?.[1];
    const innerRef = ai.match(/button "Inner"[^\n]*\[ref=(f\d+e\d+)\]/)?.[1];
    assert.ok(mainRef, ai);
    assert.ok(innerRef, ai);

    const refLocator = page.getByRef(mainRef);
    assert.equal(await refLocator.evaluateAll(nodes => nodes.length), 1);
    const handles = await refLocator.elementHandles();
    assert.equal(handles.length, 1);
    assert.equal(await handles[0].evaluate(el => el.id), 'main');
    await handles[0].dispose();
    await refLocator.dispatchEvent('click');
    assert.equal(await page.evaluate(() => window.mainHits), 1);
    await expect(refLocator).toHaveJSProperty('customProp', { answer: 42 });

    // Composed selectors containing aria-ref=
    assert.equal(await refLocator.describe('main button').evaluate(el => el.id), 'main');
    assert.equal(await refLocator.locator('span').evaluate(el => el.textContent), 'Main');
    assert.equal(await refLocator.describe('main button').evaluateAll(nodes => nodes.length), 1);
    const spanHandles = await refLocator.locator('span').elementHandles();
    assert.equal(spanHandles.length, 1);
    assert.equal(await spanHandles[0].textContent(), 'Main');
    await spanHandles[0].dispose();
    await expect(refLocator.describe('main button')).toHaveJSProperty('customProp', { answer: 42 });

    // Frame realm is preserved for iframe aria-ref evaluations
    const frameButton = page.getByRef(innerRef);
    assert.deepEqual(
      await frameButton.evaluate(el => [window === el.ownerDocument.defaultView, window.frameTag, el.id]),
      [true, 'inner-realm', 'inner']
    );
    const frameWin = await frameButton.evaluateHandle(el => window);
    assert.equal(await frameWin.evaluate(w => w.frameTag), 'inner-realm');
    await frameWin.dispose();
  });
}
