import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

async function fixture(t, name) {
  const requests = [];
  const stalled = Promise.withResolvers();
  const script = Promise.withResolvers();
  const server = createServer((req, res) => {
    requests.push({url:req.url, referer:req.headers.referer});
    if (req.url === '/held') return stalled.resolve();
    if (req.url === '/held.js') return script.resolve();
    if (req.url === '/empty') return res.writeHead(204).end();
    const headers = {'content-type':'text/html'};
    if (req.url === '/isolated') headers['cross-origin-opener-policy'] = 'same-origin';
    res.writeHead(req.url === '/loading' ? 201 : 200, headers);
    res.end('<title>' + req.url + '</title>' +
      (req.url === '/loading' ? '<script src="/held.js"></script>' : '') +
      (req.url === '/framed' ? '<iframe src="/child"></iframe>' : ''));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const browser = await engines[name].launch();
  t.after(() => browser.close());
  const context = await browser.newContext({baseURL});
  const page = await context.newPage();
  return {baseURL, context, page, requests, stalled:stalled.promise, script:script.promise};
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:45000};

  test(name + ' another tab and a replacement navigation can run before headers arrive', options, async t => {
    const {baseURL, context, page, stalled, script} = await fixture(t,name);
    const sibling = await context.newPage();
    await page.goto('/first');
    const failed = page.waitForEvent('requestfailed', r => r.url() === baseURL + '/held');
    const pending = page.goto('/held').catch(e => e);
    await stalled;
    assert.equal((await sibling.goto('/other')).url(), baseURL + '/other');
    assert.equal((await page.goto('/replacement')).url(), baseURL + '/replacement');
    assert.ok((await pending) instanceof Error);
    assert.ok((await failed).failure());
    assert.equal(await page.title(), '/replacement');

    // Once the first document has committed, the response belongs to that
    // document even when the replacement is what finally fires load.
    const committed = page.goto('/loading');
    await script;
    await page.waitForURL('/loading', {waitUntil:'commit'});
    const replacement = await page.goto('/last');
    const original = await committed;
    assert.equal(original.url(), baseURL + '/loading');
    assert.equal(original.status(), 201);
    assert.equal(replacement.status(), 200);
    assert.equal(sibling.url(), baseURL + '/other');

    // Observers have independent predicates and deadlines. A short wait
    // expiring must not consume the commit or cancel the remaining waits.
    const short = assert.rejects(page.waitForURL('/never', {timeout:25}), engines.errors.TimeoutError);
    const waits = Array.from({length:20}, () => page.waitForNavigation({url:'/observed'}));
    const earlier = page.waitForURL('/observed', {waitUntil:'commit'});
    const response = await page.goto('/observed');
    await Promise.all([short, earlier]);
    for (const observed of await Promise.all(waits)) assert.equal(observed, response);
    assert.equal(page.url(), baseURL + '/observed');

    context.setDefaultNavigationTimeout(50);
    await assert.rejects(page.goto('/held'), e => e instanceof engines.errors.TimeoutError && e.message.includes('/held'));
    context.setDefaultNavigationTimeout(undefined);
    assert.equal((await page.goto('/recovered')).url(), baseURL + '/recovered');
    await assert.rejects(page.goto('/empty'), /204 No Content|ERR_ABORTED|NS_BINDING_ABORTED/);
  });

  test(name + ' navigation metadata survives process changes without duplicate requests', options, async t => {
    const {baseURL, page, requests} = await fixture(t,name);
    const seen = [];
    page.on('request', request => {
      if (request.isNavigationRequest()) seen.push(request);
    });
    const isolated = await page.goto('/isolated');
    await isolated.finished();
    assert.equal(seen.length, 1);
    assert.equal(seen[0], isolated.request());
    assert.equal(seen[0].frame(), page.mainFrame());
    const referrer = baseURL + '/referrer';
    await page.goto('/framed', {referer:referrer});
    assert.equal(requests.find(r => r.url === '/framed').referer, referrer);
    assert.equal(requests.find(r => r.url === '/child').referer, baseURL + '/framed');
    // A passive frame snapshot must not turn a navigation into a user
    // gesture. Use the raw inspector here since evaluate() grants activation.
    for (const frame of page.frames())
      assert.equal(await frame.nonStallingRawEvaluateInExistingMainContext('navigator.userActivation.hasBeenActive'), false);
    await page.frames()[1].goto('/next', {referer:referrer});
    assert.equal(requests.find(r => r.url === '/next').referer, referrer);
    await page.setExtraHTTPHeaders({Referer:referrer});
    await assert.rejects(page.goto('/forbidden', {referer:baseURL + '/different'}), /already specified/);
    assert.equal(requests.some(r => r.url === '/forbidden'), false);
  });

  test(name + ' reload discovers a new cross-site frame and retires it on the next document', options, async t => {
    let count = 0;
    const server = createServer((req, res) => {
      const current = req.url === '/changing' ? ++count : 0;
      const title = current ? 'version ' + current : req.url;
      const child = current === 2 ? '<iframe src="http://localhost:' + server.address().port + '/child"></iframe>' : '';
      res.writeHead(200, {'content-type':'text/html', 'cache-control':'no-store'})
        .end('<!doctype html><title>' + title + '</title><body>' + child);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({baseURL});
    const page = await context.newPage();
    const main = page.mainFrame();
    await page.goto('/start');
    const initial = await page.goto('/changing');
    assert.equal(initial.frame(), main);
    assert.deepEqual(page.frames(), [main]);
    assert.equal(await page.title(), 'version 1');

    const reload = await page.reload();
    assert.equal(reload.frame(), main);
    assert.notEqual(reload, initial);
    assert.equal(await page.title(), 'version 2');
    assert.equal(page.frames().length, 2);
    const child = page.frames()[1];
    assert.equal(child.parentFrame(), main);
    assert.equal(child.url(), 'http://localhost:' + server.address().port + '/child');
    assert.equal(await child.title(), '/child');
    assert.equal(await (await child.frameElement()).contentFrame(), child);
    assert.equal((await page.reload()).frame(), main);
    assert.equal(await page.title(), 'version 3');
    assert.deepEqual(page.frames(), [main]);
    assert.equal(child.isDetached(), true);
    await assert.rejects(child.evaluate(() => 1), /detached/i);
  });
}

// Firefox commits an error document after a failed navigation and gives it an
// id of its own. Hold it back until the next navigation has started.
test('firefox a late error document does not interrupt the next navigation', {
  skip:!process.env.FIREFOX, timeout:45000,
}, async t => {
  const {baseURL, context, page} = await fixture(t, 'firefox');
  await context.setOffline(true);
  const signal = page._signal, held = [];
  let failed = false, released = false;
  page._signal = (event, reply) => {
    if (!released && failed && ['navigationpending', 'navigation', 'DOMContentLoaded', 'load'].includes(event.name)) {
      held.push([event, reply]);
      return;
    }
    if (event.name === 'navigationaborted') failed = true;
    return signal(event, reply);
  };
  await assert.rejects(page.goto('/blocked'), /Navigation failed/);
  while (!held.some(([event]) => event.name === 'DOMContentLoaded')) await page.evaluate('0').catch(() => {});
  await context.setOffline(false);
  const next = page.goto('/first');
  await new Promise(resolve => setImmediate(resolve));
  released = true;
  for (const args of held) signal(...args);
  assert.equal((await next).url(), baseURL + '/first');
  assert.equal(page.url(), baseURL + '/first');
  assert.equal(await page.title(), '/first');
});
