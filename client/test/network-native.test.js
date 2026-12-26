import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' preflight is internal while explicit OPTIONS stays observable', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const received = [];
    const server = createServer((req, res) => {
      if (req.url === '/cors') received.push(req.method);
      res.writeHead(200, {
        'access-control-allow-origin':'*',
        'access-control-allow-methods':'POST, OPTIONS',
        'access-control-allow-headers':'x-probe',
        'content-type':'text/html',
      }).end('ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const root = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const seen = [];
    page.on('request', request => { if (request.url().endsWith('/cors')) seen.push(request.method()); });
    const result = await page.evaluate(url => fetch(url, {method:'POST', headers:{'x-probe':'1'}}).then(r => r.text()), root + '/cors');
    assert.equal(result, 'ok');
    assert.deepEqual(received, ['OPTIONS','POST']);
    assert.deepEqual(seen, ['POST']);
    await page.goto(root);
    await page.evaluate(() => fetch('/cors', {method:'OPTIONS'}));
    assert.deepEqual(seen, ['POST','OPTIONS']);
    assert.deepEqual((await page.requests()).filter(r => r.url().endsWith('/cors')).map(r => r.method()), seen);

    if (name === 'chromium') {
      // Fetch.requestPaused calls the internal preflight XHR, while the
      // Network packet has type Other. There is no second XHR packet to wait for.
      const routed = [];
      await page.goto('http://localhost:' + server.address().port);
      await page.route('**/cors', route => {
        routed.push(route.request().method());
        return route.continue();
      });
      const reply = await page.evaluate(url => fetch(url, {method:'POST', headers:{'x-probe':'2'}}).then(r => r.text()), root + '/cors');
      assert.equal(reply, 'ok');
      assert.deepEqual(routed, ['POST']);
      assert.deepEqual(seen, ['POST','OPTIONS','POST']);
      assert.deepEqual(received, ['OPTIONS','POST','OPTIONS','POST']);
    }
  });

  test(name + ' background request listeners remain scoped when another context closes', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const gates = new Map();
    const server = createServer((req, res) => {
      if (gates.has(req.url)) return gates.get(req.url).resolve(res);
      res.writeHead(200, {'content-type':'text/html'}).end('<title>ready</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const first = await browser.newContext({baseURL});
    const second = await browser.newContext({baseURL});
    const pages = [await first.newPage(), await second.newPage(), await second.newPage()];
    const seen = pages.map(() => []);
    const waiting = [];
    for (const [index, page] of pages.entries()) {
      const path = '/held-' + index;
      gates.set(path, Promise.withResolvers());
      await page.goto('/start');
      page.on('requestfinished', request => {
        if (request.url().includes('/held-')) seen[index].push(request);
      });
      await page.evaluate(path => { void fetch(path).then(r => r.text()); }, path);
      waiting.push(await gates.get(path).promise);
    }
    const finish = async index => {
      const page = pages[index];
      const url = baseURL + '/held-' + index;
      const event = page.waitForEvent('requestfinished', {predicate:r => r.url() === url, timeout:5000});
      waiting[index].end('done');
      const request = await event;
      assert.equal(request.frame().page(), page);
      assert.equal(seen[index].length, 1);
      assert.equal(seen[index][0], request);
    };
    // Only the background readers are draining the pipe during each wait.
    await finish(2);
    await finish(0);
    await first.close();
    await finish(1);
    assert.deepEqual(seen.map(requests => requests.length), [1,1,1]);
  });

  test(name + ' networkidle tracks the new content while EventSource remains observable', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const server = createServer((req,res) => {
      if (req.url === '/held') return;
      if (req.url === '/events') {
        res.writeHead(200, {'content-type':'text/event-stream'});
        res.write('data: hello\n\n');
        return;
      }
      res.writeHead(200, {'content-type':'text/html'}).end('start');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await Promise.all([
      page.waitForRequest('**/held'),
      page.setContent('<script>fetch("/held")</script>'),
    ]);
    await assert.rejects(page.waitForLoadState('networkidle',{timeout:650}), /Timeout/);
    const [events] = await Promise.all([
      page.waitForResponse('**/events'),
      page.setContent('<script>window.stream = new EventSource("/events")</script>', {waitUntil:'networkidle',timeout:5000}),
    ]);
    assert.equal(events.request().resourceType(), 'eventsource');
    assert.equal(await page.evaluate(() => window.stream.readyState), 1);
  });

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

test('Chromium distinguishes concurrent fetch and XMLHttpRequest in route callbacks', {
  skip:!process.env.CHROMIUM, timeout:30000,
}, async t => {
  const server = createServer((_,response) => response.writeHead(200, {'content-type':'text/html'}).end('<title>routes</title>'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port);
  const observed = [];
  await page.route('**/resource/**', route => {
    const request = route.request();
    observed.push([new URL(request.url()).pathname.split('/')[2], request.resourceType()]);
    return route.fulfill({body:'ok'});
  });
  await page.evaluate(async () => {
    for (let i=0; i<20; i++) {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/resource/xhr/' + i);
      await Promise.all([fetch('/resource/fetch/' + i), new Promise((resolve,reject) => {
        xhr.onload = resolve;
        xhr.onerror = reject;
        xhr.send();
      })]);
    }
  });
  assert.equal(observed.length, 40);
  for (const [expected, actual] of observed) assert.equal(actual, expected);
});

test('Chromium click finishes when a redirected form submission is blocked by CSP', {
  skip:!process.env.CHROMIUM, timeout:10000,
}, async t => {
  const server = createServer((req, res) => {
    req.resume();
    if (req.method === 'POST') return res.writeHead(303, {location:'/intermediate'}).end();
    if (req.url === '/intermediate')
      return res.writeHead(302, {location:'http://localhost:' + server.address().port + '/other'}).end();
    res.writeHead(200, {'content-type':'text/html', 'content-security-policy':"form-action 'self'"})
      .end('<form method="post"><button>send</button></form>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  await page.goto(url);
  const [failed] = await Promise.all([
    page.waitForEvent('requestfailed', {timeout:3000}),
    page.getByRole('button').click({timeout:3000}),
  ]);
  assert.equal(failed.url(), url + 'intermediate');
  assert.equal(failed.redirectedFrom().method(), 'POST');
  assert.equal(page.url(), url);
});
