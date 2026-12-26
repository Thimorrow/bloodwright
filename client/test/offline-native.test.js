import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

// WebKit's online state follows the host monitor. Use GLib's base monitor
// so the loopback fixture does not depend on desktop network services.
if (process.platform === 'linux') process.env.GIO_USE_NETWORK_MONITOR = 'base';

function isOnline(page) {
  return page.evaluate(() => navigator.onLine);
}

function fetchPath(page, path) {
  return page.evaluate(async path => {
    try {
      const response = await fetch(path, { cache: 'no-store', keepalive: true });
      return await response.text();
    } catch (error) {
      return error.name;
    }
  }, path);
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' applies offline options and toggles only to pages in their context', {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const hits = new Set();
    const server = createServer((req, res) => {
      hits.add(req.url);
      res.writeHead(200, {
        'cache-control': 'no-store',
        'content-type': req.url.startsWith('/fetch') ? 'text/plain' : 'text/html',
      });
      res.end(req.url.startsWith('/fetch') ? req.url : '<title>Loopback</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());

    const context = await browser.newContext({ baseURL, offline: true });
    const page = await context.newPage();
    const other = await browser.newPage({ baseURL, offline: false });
    assert.equal(await isOnline(page), false);
    assert.equal(await isOnline(other), true);
    await assert.rejects(page.goto('/blocked-initial'), /Navigation failed/i);
    assert.equal(hits.has('/blocked-initial'), false);
    assert.equal((await other.goto('/other')).status(), 200);

    await context.setOffline(false);
    assert.equal((await page.goto('/first')).status(), 200);
    assert.equal(await isOnline(page), true);
    assert.equal(await fetchPath(page, '/fetch-online'), '/fetch-online');
    const second = await context.newPage();
    assert.equal((await second.goto('/second')).status(), 200);

    await context.setOffline(true);
    assert.equal(await isOnline(page), false);
    assert.equal(await isOnline(second), false);
    assert.equal(await fetchPath(page, '/fetch-blocked-first'), 'TypeError');
    assert.equal(await fetchPath(second, '/fetch-blocked-second'), 'TypeError');
    assert.equal(hits.has('/fetch-blocked-first'), false);
    assert.equal(hits.has('/fetch-blocked-second'), false);
    assert.equal(await isOnline(other), true);
    assert.equal(await fetchPath(other, '/fetch-other'), '/fetch-other');

    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 3000 }),
      page.evaluate(() => { window.offlinePopup = window.open('about:blank'); }),
    ]);
    assert.equal(await isOnline(popup), false);
    await popup.goto('data:text/html,<title>Offline</title>');
    assert.equal(await isOnline(popup), false);

    const late = await context.newPage();
    assert.equal(await isOnline(late), false);
    await assert.rejects(late.goto('/blocked-late'), /Navigation failed/i);
    assert.equal(hits.has('/blocked-late'), false);

    const owned = await browser.newPage({ baseURL, offline: true });
    assert.equal(await isOnline(owned), false);
    await assert.rejects(owned.goto('/blocked-owned'), /Navigation failed/i);
    assert.equal(hits.has('/blocked-owned'), false);

    await context.setOffline(false);
    for (const restored of [page, second, popup, late]) assert.equal(await isOnline(restored), true);
    assert.equal((await late.goto('/restored')).status(), 200);
    assert.equal(await fetchPath(second, '/fetch-restored'), '/fetch-restored');
    assert.equal(await isOnline(owned), false);
    await owned.context().setOffline(false);
    assert.equal((await owned.goto('/restored-owned')).status(), 200);

    await page.evaluate(() => window.offlinePopup.close());
    await page.waitForFunction(() => window.offlinePopup.closed);
    await context.setOffline(true);
    assert.equal(await isOnline(second), false);

    await context.close();
    await assert.rejects(context.setOffline(true), /Context is closed/);

    const empty = await browser.newContext({ baseURL, offline: true });
    const before = await empty.newPage();
    assert.equal(await isOnline(before), false);
    await before.close();
    await empty.setOffline(false);
    const reopened = await empty.newPage();
    assert.equal(await isOnline(reopened), true);
    assert.equal((await reopened.goto('/reopened')).status(), 200);
  });
}
