import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { expect } from '../expect.js';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' history traversal, document identity and independent load waits', {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const stylesheet = Promise.withResolvers();
    const release = Promise.withResolvers();
    const script = Promise.withResolvers();
    const server = createServer((req, res) => {
      if (req.url === '/held.js')
        return script.promise.then(() => res.writeHead(200, {'content-type':'application/javascript'}).end());
      if (req.url === '/held.css') {
        stylesheet.resolve();
        return release.promise.then(() => res.writeHead(200, {'content-type':'text/css'}).end());
      }
      res.setHeader('content-type', 'text/html; charset=utf-8');
      const css = req.url === '/slow' ? '<link rel="stylesheet" href="/held.css">' : '';
      const js = req.url === '/blocked' ? '<script src="/held.js"></script>' : '';
      res.end('<!doctype html><title>' + req.url + '</title>' + css + js);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({baseURL});
    // WebKit can start the first HTTP navigation in a different process.
    // Its original policy check is cancelled before the new request appears.
    const initial = await context.newPage();
    await initial.setContent('<a href="' + baseURL + '/linked">open</a>');
    await initial.click('a');
    assert.equal(initial.url(), baseURL + '/linked');
    await initial.close();

    const page = await context.newPage();
    await page.bringToFront();
    context.setDefaultNavigationTimeout(45);
    await assert.rejects(page.waitForURL('**/missing'), /Timeout 45ms exceeded/);
    context.setDefaultNavigationTimeout(10000);
    assert.equal(await page.goBack(), null);
    await page.goto('/first');
    await page.goto('/second');
    assert.equal((await page.goBack()).url(), baseURL + '/first');
    assert.equal((await page.goForward()).url(), baseURL + '/second');
    assert.equal(await page.goForward(), null);

    // The session history has distinct entries with identical URLs.
    await page.evaluate(() => {
      history.pushState({step:1}, '', '#step');
      history.pushState({step:2}, '', '#step');
    });
    assert.equal(await page.goBack(), null);
    assert.equal(await page.evaluate(() => history.state.step), 1);
    assert.equal(await page.goForward(), null);
    assert.equal(await page.evaluate(() => history.state.step), 2);

    // A router can canonicalize a URL in the same turn that it appeared.
    const transition = page.evaluate(() => {
      history.pushState(null, '', '/transient');
      history.replaceState(null, '', '/canonical');
    });
    await Promise.all([transition, page.waitForURL('/transient', {timeout:1000})]);
    assert.equal(page.url(), baseURL + '/canonical');
    await assert.rejects(page.waitForURL('/transient', {timeout:50}), engines.errors.TimeoutError);

    let loaded = false;
    const navigation = page.goto('/slow#fragment').then(response => {
      loaded = true;
      return response;
    });
    await stylesheet.promise;
    try {
      await page.waitForURL('/slow#fragment', {waitUntil:'domcontentloaded'});
      await page.waitForLoadState('domcontentloaded');
      const other = await context.newPage();
      await other.goto('/other');
      assert.equal(loaded, false);
      // A predicate matches at commit, but waitForURL still waits for load.
      await assert.rejects(expect(page).toHaveURL(url => url.pathname === '/slow', {timeout:80}),
        e => e.matcherResult?.timeout === 80);
      await assert.rejects(page.waitForLoadState('load', {timeout:20}), engines.errors.TimeoutError);
      await assert.rejects(page.waitForURL('**/missing', {timeout:20}), engines.errors.TimeoutError);
    } finally { release.resolve(); }
    assert.equal((await navigation).status(), 200);
    await expect(page).toHaveURL(url => url.pathname === '/slow', {timeout:1000});
    assert.equal(page.url(), baseURL + '/slow#fragment');
    await page.waitForLoadState();
    await assert.rejects(page.reload({waitUntil:'invalid'}), /waitUntil: expected/);

    try {
      const committed = await page.goto('/blocked', {waitUntil:'commit'});
      assert.equal(committed.url(), baseURL + '/blocked');
      assert.equal(await page.title(), '/blocked');
      await assert.rejects(page.waitForLoadState('domcontentloaded', {timeout:20}), engines.errors.TimeoutError);
    } finally { script.resolve(); }
    await page.waitForLoadState();

    // A form can enqueue its request after the browser acknowledged mouse-up.
    const submissions = [];
    page.on('request', request => {
      if (request.method() === 'POST') submissions.push(request.postDataJSON());
    });
    for (let i = 0; i < 3; i++) {
      await page.setContent('<form action="/save" method="post"><input name="number" value="' + i + '"><input type="submit"></form>');
      await page.click('[type=submit]');
      assert.equal(submissions.length, i + 1);
      assert.deepEqual(submissions[i], {number:String(i)});
      await page.waitForLoadState();
    }
  });
}
