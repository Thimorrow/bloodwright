import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip: !process.env[name.toUpperCase()], timeout: 30000};
  test(name + ' context.pages tracks delayed documents without event listeners', options, async t => {
    const arrived = Promise.withResolvers();
    const server = createServer((req, res) => arrived.resolve(res));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = 'http://127.0.0.1:' + server.address().port + '/delayed';
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.evaluate(url => { window.open(url); }, url);
    const res = await arrived.promise;
    assert.deepEqual(context.pages(), [page]);
    res.writeHead(200, {'content-type':'text/html'}).end('ready');
    const deadline = performance.now() + 5000;
    while (context.pages().length === 1 && performance.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(context.pages().map(p => p.url()), ['about:blank', url]);
  });

  test(name + ' popup publication follows the initial redirect and preserves context isolation', options, async t => {
    const arrived = Promise.withResolvers();
    const server = createServer((req, res) => {
      if (req.url === '/start') return arrived.resolve({req, res});
      res.writeHead(200, {'content-type':'text/html'}).end('<title>ready</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({
      viewport:{width:520,height:400}, deviceScaleFactor:2, extraHTTPHeaders:{'x-context':'shared'},
    });
    const page = await context.newPage();
    await page.goto(url);
    await page.setExtraHTTPHeaders({'x-page':'private'});
    const observed = [];
    context.on('page', other => observed.push(other.url()));
    const popup = page.waitForEvent('popup', {timeout:10000});
    const open = page.evaluate(url => { window.open(url); }, url + '/start');
    const {req, res} = await arrived.promise;
    try {
      assert.deepEqual(observed, []);
      assert.deepEqual(context.pages(), [page]);
      assert.equal(req.headers['x-context'], 'shared');
      assert.equal(req.headers['x-page'], undefined);
    } finally {
      res.writeHead(302, {location:'/final'}).end();
    }
    const [other] = await Promise.all([popup, open]);
    assert.deepEqual(observed, [url + '/final']);
    assert.equal(await other.opener(), page);
    assert.deepEqual(other.viewportSize(), {width:520,height:400});
    await other.waitForLoadState();
    assert.equal(await other.evaluate(() => devicePixelRatio), 2);
    await other.setViewportSize({width:600, height:500});
    assert.equal(await other.evaluate(() => devicePixelRatio), 2);
    assert.deepEqual(page.viewportSize(), {width:520,height:400});
    await other.close();
    assert.deepEqual(context.pages(), [page]);
  });

  test(name + ' blank popup scripts run once before window.open returns and can be removed', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.addInitScript(() => { window.privateValue = true; });
    const script = await context.addInitScript(() => { window.count = (window.count ?? 0) + 1; });
    const [popup, initial] = await Promise.all([
      page.waitForEvent('popup', {timeout:10000}),
      page.evaluate(() => {
        const child = window.open();
        return [child.count, child.privateValue];
      }),
    ]);
    assert.deepEqual(initial, [1, undefined]);
    assert.equal(popup.url(), 'about:blank');
    assert.equal(await popup.evaluate(() => window.count), 1);
    await script.dispose();
    await popup.reload();
    assert.equal(await popup.evaluate(() => window.count), undefined);
    const [second] = await Promise.all([
      page.waitForEvent('popup', {timeout:10000}),
      page.evaluate(() => { window.open('about:blank'); }),
    ]);
    assert.equal(await second.evaluate(() => window.count), undefined);
  });
}
