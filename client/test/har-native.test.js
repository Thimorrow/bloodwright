import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import bundle from '../../bench/node_modules/playwright-core/lib/utilsBundle.js';
import { APIRequestTracing } from '../api-har.js';
import { ZipArchive } from '../har-zip.js';
import * as engines from '../index.js';

const html = {'content-type':'text/html'};
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function setup(t, engine) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'blood-har-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const requests = [];
  const pages = {
    '/':res => res.writeHead(200, {...html, 'set-cookie':['first=1; Path=/', 'second=2; HttpOnly']})
      .end('<!doctype html><title>Start</title><link rel=stylesheet href=/style.css><p>recorded</p><img src=/pixel.png>'),
    '/style.css':res => res.writeHead(200, {'content-type':'text/css', 'content-encoding':'gzip'}).end(gzipSync('p { color: rgb(1, 2, 3) }')),
    '/pixel.png':res => res.writeHead(200, {'content-type':'image/png'}).end(pixel),
    '/moved':res => res.writeHead(302, {location:'/target?q=1'}).end(),
    '/target?q=1':res => res.writeHead(200, html).end('<title>Target</title>target'),
    '/data-moved':res => res.writeHead(301, {location:'/data'}).end(),
    '/data':res => res.writeHead(200, {'content-type':'application/json',
      'set-cookie':'expired=1; Max-Age=0; Expires=Sat, 01 Jan 2000 00:00:00 GMT'}).end('{"live":true}'),
    '/frame':res => res.writeHead(200, html).end('<iframe src="/moved"></iframe>'),
  };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/echo') return res.writeHead(200, {'content-type':'text/plain'}).end('echo ' + Buffer.concat(chunks));
    if (pages[req.url]) return pages[req.url](res);
    res.writeHead(404, html).end('missing');
  });
  const peers = new bundle.wsServer({server, path:'/ws'});
  peers.on('connection', peer => peer.on('message', (data, binary) => peer.send(data, {binary})));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => {
    for (const peer of peers.clients) peer.terminate();
    server.closeAllConnections();
    if (server.listening) server.close();
  };
  t.after(stop);
  const browser = await engines[engine].launch();
  t.after(() => browser.close());
  return {browser, dir, requests, stop, origin:'http://127.0.0.1:' + server.address().port};
}

const log = async path => JSON.parse(await readFile(path, 'utf8')).log;
const post = (page, url, body) => page.evaluate(([url, body]) => fetch(url, {method:'POST', body}).then(r => r.text(), () => 'failed'), [url, body]);
const get = (page, url) => page.evaluate(url => fetch(url).then(r => r.text(), () => 'failed'), url);
const color = page => page.evaluate(() => getComputedStyle(document.querySelector('p')).color);

for (const engine of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[engine.toUpperCase()], timeout:20000};

  test(engine + ' HAR records a context and replays it without the server', options, async t => {
    const {browser, dir, stop, origin} = await setup(t, engine);
    const path = join(dir, 'new', 'full.har');
    const context = await browser.newContext({recordHar:{path}});
    // Recording is not visible as a listener.
    assert.equal(context.listenerCount('request'), 0);
    const page = await context.newPage();
    await page.goto(origin + '/');
    assert.equal(await post(page, '/echo', 'one'), 'echo one');
    assert.equal(await post(page, '/echo', 'two'), 'echo two');
    const beforeFetch = Date.now();
    assert.equal(await get(page, '/data-moved'), '{"live":true}');
    await page.goto(origin + '/moved');
    await context.close();
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(join(dir, 'new')), ['full.har']);

    const {version, creator, browser:recorded, pages, entries} = await log(path);
    assert.deepEqual([version, creator.name, creator.version], ['1.2', 'Playwright', '1.66.1']);
    assert.deepEqual(recorded, {name:engine, version:browser.version()});
    assert.equal(pages.length, 1);
    assert.equal(pages[0].title, 'Target');
    assert.ok(pages[0].pageTimings.onLoad > 0);
    const find = url => entries.find(e => e.request.url === origin + url);
    const expiry = Date.parse(find('/data').response.cookies[0].expires);
    assert.ok(expiry >= beforeFetch && expiry <= Date.now());
    const main = find('/');
    assert.equal(main.pageref, pages[0].id);
    assert.equal(main._resourceType, 'document');
    assert.equal(main.serverIPAddress, '127.0.0.1');
    assert.equal(main._serverPort, Number(new URL(origin).port));
    assert.deepEqual(main.response.cookies, [{name:'first', value:'1', path:'/'}, {name:'second', value:'2', httpOnly:true}]);
    assert.match(main.response.content.text, /recorded/);
    assert.equal(main.request.bodySize, 0);
    // Sending is not measured separately. It must not look like zero.
    assert.equal(main.timings.send, -1);
    assert.equal(main.timings.ssl, -1);
    assert.ok(main.timings.wait >= 0 && main.time > 0);
    const style = find('/style.css').response;
    assert.equal(style.content.text, 'p { color: rgb(1, 2, 3) }');
    assert.equal(style.content.size, 25);
    const image = find('/pixel.png').response.content;
    assert.deepEqual([image.encoding, image.text, image.size], ['base64', pixel.toString('base64'), pixel.length]);
    assert.deepEqual(entries.filter(e => e.request.url === origin + '/echo').map(e => e.request.postData.text), ['one', 'two']);
    assert.equal(find('/moved').response.redirectURL, origin + '/target?q=1');
    assert.equal(find('/moved').response.content.text, undefined);
    assert.deepEqual(find('/target?q=1').request.queryString, [{name:'q', value:'1'}]);

    stop();
    const offline = await browser.newContext();
    await offline.routeFromHAR(path);
    const replay = await offline.newPage();
    const response = await replay.goto(origin + '/');
    assert.equal(response.status(), 200);
    assert.equal(await replay.title(), 'Start');
    assert.equal(await color(replay), 'rgb(1, 2, 3)');
    assert.equal(await replay.evaluate(() => document.querySelector('img').naturalWidth), 1);
    assert.equal(await replay.evaluate(() => document.cookie), 'first=1');
    assert.equal(await post(replay, '/echo', 'two'), 'echo two');
    assert.equal(await post(replay, '/echo', 'one'), 'echo one');
    assert.equal(await post(replay, '/echo', 'three'), 'failed');
    assert.equal(await get(replay, '/data-moved'), '{"live":true}');
    const redirected = await replay.goto(origin + '/moved');
    assert.equal(replay.url(), origin + '/target?q=1');
    assert.equal(redirected.url(), origin + '/target?q=1');
    assert.equal(await replay.title(), 'Target');
    await replay.goBack();
    assert.equal(replay.url(), origin + '/');
    await offline.close();
  });

  test(engine + ' HAR update mode replaces archives and respects page, content and filter options', options, async t => {
    const {browser, dir, origin, requests} = await setup(t, engine);
    const zip = join(dir, 'page.zip');
    await writeFile(zip, 'previous content');
    const context = await browser.newContext({baseURL:origin});
    const page = await context.newPage(), other = await context.newPage();
    await page.routeFromHAR(zip, {update:true});
    await context.routeFromHAR(join(dir, 'filtered.har'), {update:true, url:'/da*', updateContent:'embed', updateMode:'full'});
    await other.goto('/target?q=1');
    await page.goto('/');
    assert.equal(await post(page, '/echo', 'attached'), 'echo attached');
    assert.equal(await get(page, '/data'), '{"live":true}');
    // The page is closed first. Its recording is complete nevertheless.
    await page.close();
    await context.close();

    const archive = await ZipArchive.open(zip);
    const {entries, pages} = JSON.parse(await archive.read('har.har', 1e7)).log;
    assert.equal(pages, undefined);
    // Firefox can request a stylesheet twice. Both requests reach the server.
    assert.deepEqual([...new Set(entries.map(e => new URL(e.request.url).pathname))].sort(), ['/', '/data', '/echo', '/pixel.png', '/style.css']);
    const main = entries.find(e => e.request.url === origin + '/');
    assert.deepEqual([main.pageref, main.time, main.request.bodySize, main.request.cookies, main.serverIPAddress], [undefined, -1, -1, [], undefined]);
    assert.deepEqual(main.timings, {send:-1, wait:-1, receive:-1});
    assert.match(main.response.content._file, /^[0-9a-f]{40}\.html$/);
    assert.match((await archive.read(main.response.content._file, 1e6)).toString(), /recorded/);
    const sent = entries.find(e => e.request.url === origin + '/echo').request.postData;
    assert.equal((await archive.read(sent._file, 100)).toString(), 'attached');
    const filtered = await log(join(dir, 'filtered.har'));
    assert.deepEqual(filtered.entries.map(e => [e.request.url, e.response.content.text]), [[origin + '/data', '{"live":true}']]);

    requests.length = 0;
    const second = await browser.newContext({baseURL:origin});
    const replay = await second.newPage(), live = await second.newPage();
    await replay.routeFromHAR(zip);
    await replay.goto('/');
    assert.equal(await color(replay), 'rgb(1, 2, 3)');
    assert.equal(await post(replay, '/echo', 'attached'), 'echo attached');
    assert.deepEqual(requests, []);
    await live.goto('/target?q=1');
    // Firefox also asks for an icon on the page without routes.
    assert.deepEqual(requests.filter(r => r !== 'GET /favicon.ico'), ['GET /target?q=1']);
    await replay.unrouteAll({behavior:'wait'});
    assert.equal(await post(replay, '/echo', 'live'), 'echo live');
    await second.close();
  });

  test(engine + ' HAR notFound, url filter and damaged entries', options, async t => {
    const {browser, dir, origin, requests} = await setup(t, engine);
    const path = join(dir, 'partial.har');
    const answer = (url, content, status = 200, headers = [{name:'content-type', value:'text/plain'}]) =>
      ({request:{method:'GET', url:origin + url, headers:[]}, response:{status, headers, content}});
    await writeFile(path, JSON.stringify({log:{entries:[
      answer('/data', {text:'recorded'}), answer('/style.css', {_file:'../outside'}), answer('/pending', {}, -1),
    ]}}));
    const context = await browser.newContext({baseURL:origin});
    const page = await context.newPage();
    await page.goto('/target?q=1');
    await page.routeFromHAR(path, {notFound:'fallback'});
    assert.equal(await get(page, '/data'), 'recorded');
    assert.equal(await post(page, '/data', 'x'), '{"live":true}');
    assert.equal(await get(page, '/style.css'), 'p { color: rgb(1, 2, 3) }');
    await page.unrouteAll();

    await page.routeFromHAR(path);
    requests.length = 0;
    assert.equal(await get(page, '/data'), 'recorded');
    assert.equal(await get(page, '/data-moved'), 'failed');
    assert.equal(await get(page, '/style.css'), 'failed');
    // A cancelled recording stays pending and does not block the page.
    const pending = page.evaluate(() => Promise.race([
      fetch('/pending').then(() => 'answered', () => 'failed'), new Promise(resolve => setTimeout(() => resolve('pending'), 300))]));
    assert.equal(await pending, 'pending');
    assert.equal(await page.title(), 'Target');
    assert.deepEqual(requests, []);
    await page.unrouteAll();

    await page.routeFromHAR(path, {url:'**/data*'});
    assert.equal(await get(page, '/data'), 'recorded');
    assert.equal(await get(page, '/data-moved'), 'failed');
    assert.equal(await post(page, '/echo', 'live'), 'echo live');
    await page.unrouteAll();
    await page.routeFromHAR(path, {notFound:'abort'});
    requests.length = 0;
    await assert.rejects(page.goto('/'), /Navigation failed/);
    assert.deepEqual(requests, []);
    await context.close();
  });

  test(engine + ' HAR redirects restart page, click and frame navigations at the final address', options, async t => {
    const {browser, dir, origin, requests} = await setup(t, engine);
    const path = join(dir, 'redirect.har');
    const recording = await browser.newContext({recordHar:{path, mode:'minimal'}});
    const first = await recording.newPage();
    await first.goto(origin + '/frame');
    await recording.close();

    const context = await browser.newContext();
    await context.routeFromHAR(path, {notFound:'fallback'});
    const page = await context.newPage();
    requests.length = 0;
    await page.goto(origin + '/frame');
    const child = page.frames()[1];
    await child.waitForURL(origin + '/target?q=1');
    assert.equal(await child.title(), 'Target');
    const response = await child.goto(origin + '/moved');
    assert.equal(child.url(), origin + '/target?q=1');
    assert.equal(response.url(), origin + '/target?q=1');
    await page.setContent('<a href="/moved">go</a>');
    const [navigation] = await Promise.all([page.waitForNavigation(), page.click('a')]);
    assert.equal(navigation.url(), origin + '/target?q=1');
    assert.equal(await page.evaluate(() => location.href), origin + '/target?q=1');
    assert.deepEqual(requests, []);
    await context.close();
  });

  test(engine + ' HAR saves owned pages, route results, sockets and open requests', options, async t => {
    const {browser, dir, origin} = await setup(t, engine);
    const path = join(dir, 'page.har');
    const page = await browser.newPage({recordHar:{path}, baseURL:origin});
    await page.goto('/target?q=1');
    await page.route('**/changed', route => route.continue({url:origin + '/echo', method:'POST', postData:'changed', headers:{'x-test':'yes', 'content-type':'text/plain'}}));
    await page.route('**/mocked', route => route.fulfill({body:'mocked', contentType:'text/plain'}));
    await page.route('**/blocked', route => route.abort());
    await page.route('**/held', () => {});
    assert.equal(await get(page, '/changed'), 'echo changed');
    assert.equal(await get(page, '/mocked'), 'mocked');
    assert.equal(await get(page, '/blocked'), 'failed');
    await page.evaluate(url => new Promise(resolve => {
      const socket = new WebSocket(url);
      socket.onopen = () => socket.send('hello');
      socket.onmessage = () => { socket.onclose = resolve; socket.close(); };
    }), origin.replace('http', 'ws') + '/ws');
    await page.evaluate(() => { fetch('/held').catch(() => {}); return new Promise(resolve => setTimeout(resolve, 100)); });
    const started = performance.now();
    await page.close();
    assert.ok(performance.now() - started < 4000);

    const {entries} = await log(path);
    const find = url => entries.find(e => e.request.url.endsWith(url));
    const changed = find('/echo');
    assert.deepEqual([changed.request.method, changed.request.postData.text, changed.response.content.text], ['POST', 'changed', 'echo changed']);
    assert.ok(changed.request.headers.some(h => h.name === 'x-test' && h.value === 'yes'));
    assert.equal(changed._wasContinued, true);
    assert.equal(find('/mocked')._wasFulfilled, true);
    assert.equal(find('/mocked').response.content.text, 'mocked');
    assert.equal(find('/blocked')._wasAborted, true);
    assert.ok(find('/blocked').response._failureText);
    assert.deepEqual([find('/held').response.status, find('/held').response.bodySize], [-1, -1]);
    const socket = find('/ws');
    assert.equal(socket._resourceType, 'websocket');
    const messages = socket._webSocketMessages;
    assert.deepEqual(messages.map(({type, opcode, data}) => ({type, opcode, data})), [
      {type:'send', opcode:1, data:'hello'}, {type:'receive', opcode:1, data:'hello'}]);
    assert.ok(messages.every(m => Number.isFinite(m.time) && m.time > 0));
    assert.ok(messages[1].time >= messages[0].time);
    assert.equal(socket.time, messages[1].time - messages[0].time);

    // A route handler may close its own page.
    const nested = join(dir, 'nested.har');
    const closing = await browser.newPage({recordHar:{path:nested}, baseURL:origin});
    await closing.goto('/target?q=1');
    let closed;
    await closing.route('**/data', () => closed = closing.close());
    await assert.rejects(closing.goto('/data'));
    await closed;
    assert.ok(closing.isClosed());
    assert.equal((await log(nested)).entries[0].response.status, 200);
  });

  test(engine + ' HAR refuses links and closes the context after a failed save', options, async t => {
    const {browser, dir, origin} = await setup(t, engine);
    const target = join(dir, 'private.txt');
    await writeFile(target, 'untouched');
    const link = join(dir, 'link.har');
    await symlink(target, link);
    for (const [path, error] of [[link, /not a regular file/], [join(target, 'test.har'), /ENOTDIR|EEXIST/]]) {
      const context = await browser.newContext({recordHar:{path}});
      const page = await context.newPage();
      await page.goto(origin + '/target?q=1');
      const closed = once(context, 'close').catch(() => {});
      const events = [];
      context.on('close', () => events.push('close'));
      await assert.rejects(context.close(), error);
      await closed;
      assert.deepEqual(events, ['close']);
      assert.ok(!browser.contexts().includes(context));
      await context.close();
    }
    assert.equal(await readFile(target, 'utf8'), 'untouched');

    // An open dialog blocks scripts, but not the recording.
    const path = join(dir, 'dialog.har');
    const context = await browser.newContext({recordHar:{path}});
    const page = await context.newPage();
    await page.goto(origin + '/target?q=1');
    const dialog = page.waitForEvent('dialog');
    await page.evaluate(() => { setTimeout(() => alert('open'), 0); });
    await dialog;
    const started = performance.now();
    await context.close();
    assert.ok(performance.now() - started < 3000);
    assert.equal((await log(path)).pages[0].title, 'Target');
    await rm(path);
    assert.deepEqual((await readdir(dir)).sort(), ['link.har', 'private.txt']);
    await assert.rejects(browser.newContext({recordHar:{path:join(dir, 'a.har'), content:'none'}}), /embed\|attach\|omit/);
  });
}

test('chromium persistent context records its first page', {skip:!process.env.CHROMIUM, timeout:20000}, async t => {
  const {dir, origin} = await setup(t, 'chromium');
  const path = join(dir, 'persistent.har');
  const context = await engines.chromium.launchPersistentContext(join(dir, 'profile'), {recordHar:{path, content:'omit'}});
  await context.pages()[0].goto(origin + '/target?q=1');
  await context.close();
  const {pages, entries} = await log(path);
  assert.deepEqual(pages.map(page => page.title), ['Target']);
  assert.equal(entries.length, 1);
  assert.deepEqual([entries[0].response.content.text, entries[0].response.content.size > 0], [undefined, true]);
});

test('an API recording reports the certificate and is serialized entry by entry', async t => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'blood-har-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  // A public certificate only, with the common name har-test.
  const certificates = `-----BEGIN CERTIFICATE-----
MIIBfTCCASOgAwIBAgIUG9Rn6Zt4i/71s5hgJYHtrl2hsQ4wCgYIKoZIzj0EAwIw
EzERMA8GA1UEAwwIaGFyLXRlc3QwIBcNMjYxMjI2MjM1NTMzWhgPMjEyNjEyMDIy
MzU1MzNaMBMxETAPBgNVBAMMCGhhci10ZXN0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE/KSy7lRxOU07H5SSm8TmJsxf6KJN402iRPajX3a01lACUguozss/bM1N
7sFFbNorp2osnkyfuC1X7zahzUObmqNTMFEwHQYDVR0OBBYEFAhHHbrWue5tL1Kl
tp9kxSI0YoX0MB8GA1UdIwQYMBaAFAhHHbrWue5tL1Kltp9kxSI0YoX0MA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIgZyjEup74Nk4nCj/VtRMkNmN0
5hA+AX7pC+Vli8rnP+wCIQCTWEW6ykm9CK2Ox8csuINj/kkzGqhBLH6TjnQ+hpk7
sA==
-----END CERTIFICATE-----`;
  const worker = {send:async method => method === 'storageState' ? {cookies:[]} :
    {url:'https://example.com/', status:200, statusText:'OK', headers:[], bodyBase64:'aGk=', tls:{protocol:'TLSv1.3', certificates}}};
  const tracing = new APIRequestTracing(async () => ({}), '1.0');
  const stringify = JSON.stringify;
  for (const name of ['api.har', 'api.har.zip']) {
    const path = join(dir, name);
    await tracing.startHar(path);
    for (let i = 0; i < 2; i++) {
      await tracing.recording.fetch({worker, context:'', lookup:undefined, decode:async () => {},
        defaults:{extraHTTPHeaders:[], timeout:0, maxRedirects:0},
        payload:{url:'https://example.com/', method:'GET', headers:[], params:[]}});
    }
    // The whole log in one string would fail beyond the V8 string limit.
    t.mock.method(JSON, 'stringify', (value, ...rest) => {
      assert.ok(!value?.log);
      return stringify(value, ...rest);
    });
    await tracing.stopHar();
    t.mock.restoreAll();
    const bytes = await readFile(path);
    const {entries} = JSON.parse(name.endsWith('.zip') ? await (await ZipArchive.open(path)).read('har.har', 1e7) : bytes).log;
    assert.equal(entries.length, 2);
    const {validFrom, validTo, ...names} = entries[0]._securityDetails;
    assert.deepEqual(names, {protocol:'TLSv1.3', subjectName:'har-test', issuer:'har-test'});
    assert.ok(validTo > validFrom);
  }
});
