import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '../index.js';
import { hostMatcher } from '../socks.js';
import { PlaywrightServer } from '../run-server.mjs';

const root = mkdtempSync(join(tmpdir(), 'blood-shared-'));
after(() => rmSync(root, {recursive:true, force:true}));
const native = {skip:!process.env.CHROMIUM, timeout:60000};

async function serve(t, handler) {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'http://127.0.0.1:' + server.address().port;
}
async function until(check) {
  for (const end = Date.now() + 10000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 20)))
    if (await check()) return;
  assert.fail('Condition was not met: ' + check);
}
async function shared(t) {
  const server = await chromium.launchServer({_sharedBrowser:true});
  t.after(() => server.close());
  return () => chromium.connect(server.wsEndpoint());
}

test('exposed host patterns match whole names and ports', () => {
  const match = (pattern, host, port = 80) => hostMatcher(pattern)(host, port);
  assert.ok(match('*', 'anything.test'));
  assert.ok(match('<loopback>', '::1') && match('<loopback>', 'a.localhost') && match('<loopback>', '127.0.0.1'));
  assert.ok(!match('<loopback>', '127.0.0.1.example.test') && !match('<loopback>', 'notlocalhost'));
  assert.ok(match('*.app.test', 'x.app.test') && !match('*.app.test', 'app.test') && !match('app.test', 'x.app.test'));
  assert.ok(match('a.test, b.test:8080', 'b.test', 8080) && !match('b.test:8080', 'b.test', 80));
  assert.ok(match('[::1]:90', '::1', 90) && match('::1', '::1') && !match('', 'a.test'));
  assert.throws(() => hostMatcher(1), /expected string/);
});

test('a profile endpoint is only read from a temporary directory', async () => {
  const saved = {...process.env};
  try {
    const profile = join(root, 'profile');
    mkdirSync(profile);
    const url = 'remote-debugging://chromium?' + new URLSearchParams({userDataDir:profile});
    await assert.rejects(chromium.connectOverCDP(url), /DevToolsActivePort file not found/);
    writeFileSync(join(profile, 'DevToolsActivePort'), '80\nhttp://example.test/');
    await assert.rejects(chromium.connectOverCDP(url), /invalid DevToolsActivePort/);
    await assert.rejects(chromium.connectOverCDP('remote-debugging://chromium?' + new URLSearchParams({userDataDir:homedir()})), /only supports temporary profiles/);
    if (process.platform === 'linux') {
      process.env.CHROME_USER_DATA_DIR = homedir();
      await assert.rejects(chromium.connectOverCDP('chrome'), /only supports temporary profiles/);
      for (const name of ['CHROME_USER_DATA_DIR', 'CHROME_CONFIG_HOME', 'XDG_CONFIG_HOME']) delete process.env[name];
      await assert.rejects(chromium.connectOverCDP('chrome'), /default profile of chrome is not available/);
    }
  } finally {
    for (const name of ['CHROME_USER_DATA_DIR', 'CHROME_CONFIG_HOME', 'XDG_CONFIG_HOME'])
      if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

test('discovery only uses loopback proxies and honours NO_PROXY', async t => {
  const seen = [];
  const proxy = await serve(t, (request, response) => { seen.push(request.url); response.writeHead(404).end(); });
  const target = await serve(t, (_, response) => response.writeHead(410).end());
  const names = ['HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const name of names) delete process.env[name];
    process.env.HTTP_PROXY = proxy;
    await assert.rejects(chromium.connectOverCDP(target), /status 404/);
    process.env.NO_PROXY = 'example.test,127.0.0.1';
    await assert.rejects(chromium.connectOverCDP(target), /status 410/);
    delete process.env.NO_PROXY;
    process.env.HTTP_PROXY = 'http://192.0.2.1:3128';
    await assert.rejects(chromium.connectOverCDP(target), /status 410/);
    assert.deepEqual(seen, [target + '/json/version/']);
  } finally {
    for (const name of names) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

test('contexts, popups and closes reach every client', native, async t => {
  const connect = await shared(t);
  const a = await connect(), b = await connect();
  const context = await a.newContext({baseURL:'http://app.test', locale:'de-DE'});
  await until(() => b.contexts().length === 1);
  const page = await context.newPage();
  const other = b.contexts()[0];
  await until(() => other.pages().length === 1);
  assert.equal(await other.pages()[0].evaluate(() => navigator.language), 'de-DE');
  const popup = other.waitForEvent('page');
  await page.evaluate(() => { window.open('about:blank'); });
  assert.equal(await (await popup).evaluate(() => 6 * 7), 42);
  await until(() => context.pages().length === 2);

  const closed = new Promise(resolve => context.on('close', resolve));
  await other.close();
  await closed;
  assert.equal(a.contexts().length, 0);
  await assert.rejects(page.evaluate('1'), /closed/);
  // The connection is still usable, and the context can be created again.
  const next = await a.newPage();
  assert.equal(await next.evaluate('1 + 1'), 2);
  await Promise.all([a.close(), b.close()]);
});

test('emulation survives the client which shared it', native, async t => {
  const connect = await shared(t);
  const a = await connect(), page = await (await a.newContext({viewport:{width:640, height:480}})).newPage();
  const b = await connect(), same = b.contexts()[0].pages()[0];
  await page.setViewportSize({width:501, height:402});
  await until(() => same.viewportSize().width === 501);
  await a.close();
  await until(async () => await same.evaluate(() => innerWidth) === 501);
  const c = await connect();
  await until(() => c.contexts()[0].pages()[0].viewportSize().width === 501);
  await c.close();
  assert.equal(await same.evaluate(() => innerWidth), 501);
  await b.close();
});

test('a request is decided once although the client which holds it leaves', native, async t => {
  const url = await serve(t, (request, response) => {
    response.writeHead(200, {'Content-Type':'text/html'}).end('<p>server ' + request.url + ' ' + request.headers.extra + '</p>');
  });
  const connect = await shared(t);
  for (const outcome of ['fulfill', 'continue']) {
    const a = await connect(), page = await a.newPage();
    const b = await connect(), same = b.contexts().at(-1).pages()[0];
    const held = Promise.withResolvers();
    await page.route('**/x', route => held.resolve(route));
    await same.route('**/x', route => route.fulfill({contentType:'text/html', body:'<p>second</p>'}));
    const navigation = page.goto(url + '/x');
    const route = await held.promise;
    // Chromium asked the newer client first. Its session ends with b.
    await b.close();
    await new Promise(resolve => setTimeout(resolve, 300));
    if (outcome === 'fulfill') await route.fulfill({contentType:'text/html', body:'<p>first</p>'});
    else await route.continue({headers:{...route.request().headers(), extra:'yes'}});
    await navigation;
    assert.equal(await page.textContent('p'), outcome === 'fulfill' ? 'first' : 'server /x yes');
    await page.context().close();
    await a.close();
  }
});

test('request overrides of the first client reach the next one and the server', native, async t => {
  const url = await serve(t, (request, response) => {
    response.writeHead(200, {'Content-Type':'text/html'}).end('<p>' + request.headers.first + ' ' + request.headers.second + '</p>');
  });
  const connect = await shared(t);
  const a = await connect(), page = await a.newPage();
  const b = await connect(), same = b.contexts()[0].pages()[0];
  await page.route('**/*', route => route.fallback({headers:{...route.request().headers(), first:'1'}}));
  await same.route('**/*', route => route.continue({headers:{...route.request().headers(), second:'2'}}));
  await page.goto(url);
  assert.equal(await page.textContent('p'), '1 2');
  // One interceptor less, and none at all.
  await page.unrouteAll();
  await page.goto(url);
  assert.equal(await page.textContent('p'), 'undefined 2');
  await same.unrouteAll();
  await page.goto(url);
  assert.equal(await page.textContent('p'), 'undefined undefined');
  await Promise.all([a.close(), b.close()]);
});

test('a client which dies leaves no paused clock, binding or predicate', native, async t => {
  const connect = await shared(t);
  const a = await connect(), page = await a.newPage();
  const b = await connect(), same = b.contexts()[0].pages()[0];
  await page.exposeFunction('answer', () => 42);
  assert.equal(await same.evaluate(() => { globalThis.copy = globalThis.answer; return globalThis.answer(); }), 42);
  await page.clock.install({time:1000});
  await page.clock.pauseAt(5000);
  const waiting = page.waitForFunction(() => { globalThis.count = (globalThis.count ?? 0) + 1; }, undefined, {polling:10}).catch(error => error);
  await until(async () => await same.evaluate(() => globalThis.count) > 2);
  a._driver.abort(Error('Killed'));
  assert.match((await waiting).message, /Killed|closed/);
  await same.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
  assert.equal(await same.evaluate(() => typeof globalThis.answer), 'undefined');
  assert.match(await same.evaluate(() => globalThis.copy().catch(error => error.message)), /binding "answer" has been removed/);
  await new Promise(resolve => setTimeout(resolve, 2500));
  const count = await same.evaluate(() => globalThis.count);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(await same.evaluate(() => globalThis.count), count);
  await b.close();
});

test('run-server starts a browser for each client and limits their number', native, async t => {
  const artifactsDir = join(root, 'artifacts');
  const server = new PlaywrightServer({maxConnections:1, artifactsDir});
  t.after(() => server.close());
  const endpoint = await server.listen();
  assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/[a-f\d]{32}$/);
  const first = await chromium.connect(endpoint);
  assert.equal(await (await first.newPage()).evaluate('6 * 7'), 42);
  await assert.rejects(chromium.connect(endpoint), /Too many connections/);
  await first.close();
  await until(() => !server._dontReuseBrowsers.size);
  const second = await chromium.connect(endpoint);
  assert.equal(second.contexts().length, 0);
  assert.equal(existsSync(artifactsDir), false);
  const disconnected = once(second, 'disconnected');
  await server.close();
  await disconnected;
  assert.throws(() => new PlaywrightServer({mode:'extension'}), /only supports the default mode/);
});

test('an exposed network needs a server which supports it and ends with the client', native, async t => {
  const url = await serve(t, (_, response) => response.end('exposed'));
  const plain = await chromium.launchServer();
  t.after(() => plain.close());
  await assert.rejects(chromium.connect(plain.wsEndpoint(), {exposeNetwork:'*'}), /requires a server started with/);
  const server = new PlaywrightServer();
  t.after(() => server.close());
  const browser = await chromium.connect(await server.listen(), {exposeNetwork:'local.playwright'});
  const page = await browser.newPage();
  const {port} = new URL(url);
  await page.goto('http://local.playwright:' + port);
  assert.equal(await page.textContent('body'), 'exposed');
  assert.equal(await (await page.request.get('http://local.playwright:' + port)).text(), 'exposed');
  // Enough data to exceed the buffers on the way.
  const large = await serve(t, (_, response) => response.end(Buffer.alloc(12 * 1024 * 1024, 65)));
  const size = await page.evaluate(address => fetch(address).then(r => r.arrayBuffer()).then(b => b.byteLength).catch(e => e.message),
    'http://local.playwright:' + port + '/').then(() => page.goto('http://local.playwright:' + new URL(large).port))
    .then(() => page.evaluate(() => document.body.innerText.length));
  assert.equal(size, 12 * 1024 * 1024);
  await browser.close();
});

test('the run-server command ends with its input', native, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../run-server.mjs', import.meta.url)), 'run-server', '--port=0'], {stdio:['pipe', 'pipe', 'inherit']});
  const [line] = await once(child.stdout.setEncoding('utf8'), 'data');
  const browser = await chromium.connect(line.replace('Listening on ', '').trim());
  await browser.newPage();
  child.stdin.end();
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  await until(() => !browser.isConnected());
});

test('failed WebSocket routing releases only newly acquired page locks', native, async t => {
  const connect = await shared(t);
  const a = await connect();
  const context = await a.newContext();
  const pages = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
  for (const [i, page] of pages.entries()) await page.goto('data:text/html,' + i);
  const b = await connect();
  const peer = page => b.contexts()[0].pages().find(other => other.url() === page.url());
  const route = owner => owner.routeWebSocket('**', () => {});
  await route(pages[0]);
  await route(peer(pages[2]));
  await assert.rejects(route(context), /already routing WebSockets/);
  await route(peer(pages[1]));
  await assert.rejects(route(peer(pages[0])), /already routing WebSockets/);
  await b.close();
  await a.close();
});
