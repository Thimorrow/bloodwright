import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' overlays stay isolated, survive navigation and leave image assertions alone', {
    skip:!process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.setHeader('content-security-policy', "style-src 'none'; script-src 'none'");
      response.end('<title>' + request.url + '</title><p>page</p>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    const page = await (await browser.newContext()).newPage();
    const glass = () => page.evaluate(() => document.querySelectorAll('x-pw-glass').length);
    const appears = async () => {
      for (const end = performance.now() + 5000; !await glass();) assert.ok(performance.now() < end, 'overlay is missing');
    };
    await page.goto(origin + '/one');
    const plain = await page.screenshot();
    const same = async expected => assert.equal((await page.screenshot()).equals(plain), expected);

    const first = await page.screencast.showOverlay('<p>\u2028"overlay</p><img src="x" onerror="document.title=1">');
    const second = await page.screencast.showOverlay('<p>second</p>');
    assert.equal(await glass(), 1);
    await same(false);
    assert.deepEqual(await page.evaluate(() => [
      Object.getOwnPropertyNames(window).filter(key => key.includes('overlays')),
      document.querySelector('x-pw-glass').shadowRoot, document.elementFromPoint(20, 20)?.localName.startsWith('x-pw'),
    ]), [[], null, false]);

    await page.screencast.hideOverlays();
    await same(true);
    // A matcher must not reveal what the test has hidden.
    await page.screencast._withoutOverlays(async () => same(true));
    await same(true);
    await page.goto(origin + '/two');
    await appears();
    await same(true);
    await page.screencast.showOverlays();
    await same(false);
    await assert.rejects(page.screencast._withoutOverlays(async () => {
      await same(true);
      const added = await page.screencast.showOverlay('<p>added</p>');
      await page.reload();
      await appears();
      await same(true);
      await added.dispose();
      throw Error('capture failed');
    }), /capture failed/);
    await same(false);

    await first.dispose();
    await first.dispose();
    await second[Symbol.asyncDispose]();
    assert.equal(await glass(), 0);
    await same(true);
    await page.reload();
    assert.equal(await glass(), 0);
    assert.equal(await page.title(), '/two');

    await page.screencast.showOverlay('<p>brief</p>', {duration:1});
    assert.equal(await glass(), 0);
    await assert.rejects(page.screencast.showOverlay(1), TypeError);
    await assert.rejects(page.screencast.showOverlay('', {duration:NaN}), TypeError);
    const other = await page.context().newPage();
    const last = await page.screencast.showOverlay('<p>last</p>');
    assert.equal(await other.evaluate(() => document.querySelectorAll('x-pw-glass').length), 0);
    await page.close();
    await last.dispose();
    await assert.rejects(page.screencast.showOverlay('<p>closed</p>'), /closed/);
  });
}
