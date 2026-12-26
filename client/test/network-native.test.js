import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' browser requests, redirects, delayed routing and cookie isolation', {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const hits = [];
    const server = createServer((req, res) => {
      hits.push(req.url);
      if (req.url === '/redirect') return res.writeHead(302, {location:'/home'}).end();
      if (req.url === '/home') return res.writeHead(200, {
        'content-type':'text/html', 'set-cookie':'fromBrowser=one; Path=/',
      }).end('<button>Start</button>');
      if (req.url === '/api') res.setHeader('set-cookie', 'fromAPI=two; Path=/');
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({cookie:req.headers.cookie ?? '', trace:req.headers['x-trace']}));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    t.after(() => server.close());
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({baseURL, extraHTTPHeaders:{'X-Trace':'browser'}});
    const page = await context.newPage();
    const response = await page.goto('/redirect');
    assert.equal(response.url(), baseURL + '/home');
    assert.equal(response.status(), 200);
    assert.equal(await response.text(), '<button>Start</button>');
    const request = response.request();
    assert.equal(request.redirectedFrom().url(), baseURL + '/redirect');
    assert.equal(request.redirectedFrom().redirectedTo(), request);
    assert.equal(request.frame(), page.mainFrame());
    assert.equal(page.request, context.request);
    const api = await page.request.get('/api');
    assert.deepEqual(await api.json(), {cookie:'fromBrowser=one',trace:'browser'});
    assert.match(await page.evaluate(() => document.cookie), /fromAPI=two/);
    const other = await browser.newContext({baseURL});
    assert.equal((await (await other.request.get('/echo')).json()).cookie, '');
    await other.close();

    const handlers = [];
    await page.route('**/echo', route => {
      handlers.push(route.request().headers()['x-trace']);
      return route.continue();
    });
    await page.route('**/echo', route => route.fallback({headers:{'X-Trace':'changed'}}), {times:1});
    const [echo, body] = await Promise.all([
      page.waitForResponse('**/echo', {timeout:3000}),
      page.evaluate(() => fetch('/echo').then(r => r.json())),
    ]);
    assert.deepEqual(await echo.json(), body);
    assert.equal(body.trace, 'changed');
    assert.equal(await page.evaluate(() => fetch('/echo').then(r => r.json()).then(data => data.trace)), 'browser');
    assert.deepEqual(handlers, ['changed','browser']);

    // The browser must keep the original request paused while accepting
    // other commands. A timeout-induced abort would make the fetch reject.
    const paused = Promise.withResolvers();
    await page.route('**/held', route => paused.resolve(route));
    const fetch = page.evaluate(() => window.fetch('/held').then(r => r.text()));
    const route = await paused.promise;
    assert.equal(await page.locator('button').innerText(), 'Start');
    await route.fulfill({body:'resume'});
    assert.equal(await fetch, 'resume');
    assert.ok(!hits.includes('/held'));
    await page.route('**/blocked', route => route.abort());
    const [failed] = await Promise.all([
      page.waitForEvent('requestfailed', {predicate:r => r.url().endsWith('/blocked'), timeout:3000}),
      page.evaluate(() => window.fetch('/blocked').catch(() => null)),
    ]);
    assert.ok(failed.failure().errorText);
    assert.equal(await failed.response(), null);
    assert.ok(!hits.includes('/blocked'));
    const abort = new AbortController();
    const wait = page.waitForRequest('**/cancelled', {signal:abort.signal});
    abort.abort();
    await assert.rejects(wait, {name:'AbortError'});
    assert.equal(page.listenerCount('request'), 0);
  });
}
