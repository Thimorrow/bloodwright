import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { connect as tcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { chromium, firefox } from '../index.js';
import { ignoredDefaults, checkLaunchArgs } from '../attachment.js';

const registry = mkdtempSync(join(tmpdir(), 'blood-registry-'));
process.env.PWTEST_SERVER_REGISTRY = registry;
after(() => rmSync(registry, {recursive:true, force:true}));

// These run a real browser through the built driver.
const native = {skip:!process.env.CHROMIUM, timeout:60000};

function handshake(endpoint, {path, headers = {}} = {}) {
  const url = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const request = http.request({host:url.hostname, port:url.port, path:path ?? url.pathname, agent:false, headers:{
      Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Version':'13',
      'Sec-WebSocket-Key':randomBytes(16).toString('base64'), ...headers}});
    request.on('error', reject);
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.end();
  });
}

test('launch options are validated with Playwright messages', async () => {
  const port = /Cannot specify a port without launching as a server\./;
  await assert.rejects(chromium.launch({port:1234}), port);
  await assert.rejects(chromium.launchPersistentContext('foo', {port:1234}), port);
  const profile = /Pass userDataDir parameter to 'browserType\.launchPersistentContext'/;
  await assert.rejects(chromium.launchPersistentContext(), profile);
  await assert.rejects(chromium.launchPersistentContext(5), profile);
  await assert.rejects(chromium.launch({args:['--user-data-dir=x']}), profile);
  await assert.rejects(chromium.launch({userDataDir:'x'}), /userDataDir option is not supported/);
  await assert.rejects(chromium.launch({args:['--remote-debugging-pipe']}), /manages remote debugging connection/);
  await assert.rejects(chromium.launch({args:['--remote-debugging-address=0.0.0.0']}), /Unsupported browser argument/);
  assert.deepEqual(checkLaunchArgs('chromium', ['--disable-web-security']), ['--disable-web-security']);
});

test('ignoreDefaultArgs accepts booleans and string arrays in Chromium', t => {
  t.mock.method(process, 'emitWarning', () => {});
  assert.deepEqual(ignoredDefaults('chromium', false), {});
  assert.deepEqual(ignoredDefaults('firefox', []), {});
  assert.deepEqual(ignoredDefaults('chromium', ['--hide-scrollbars']),
    {showScrollbars:true, ignoreDefaultArgs:['--hide-scrollbars']});
  assert.equal(process.emitWarning.mock.callCount(), 0);
  assert.deepEqual(ignoredDefaults('chromium', ['--disable-back-forward-cache']),
    {showScrollbars:false, ignoreDefaultArgs:['--disable-back-forward-cache']});
  assert.deepEqual(ignoredDefaults('chromium', true), {showScrollbars:true, ignoreAllDefaultArgs:true});
  // The driver now handles both forms, including non-scrollbar flags.
  assert.equal(process.emitWarning.mock.callCount(), 0);
  assert.throws(() => ignoredDefaults('chromium', [1]), /boolean or an array of strings/);
  assert.throws(() => ignoredDefaults('webkit', true), /only supported in Chromium/);
});

test('Chromium actually removes requested default flags', {
  skip:!process.env.CHROMIUM || !['darwin','linux'].includes(process.platform), timeout:20000,
}, async () => {
  const flag = '--disable-back-forward-cache';
  for (const ignoreDefaultArgs of [false,[flag],true]) {
    const server = await chromium.launchServer({ignoreDefaultArgs});
    try {
      const pid = server.process().pid;
      const args = process.platform === 'linux'
        ? readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0')
        : execFileSync('ps',['-ww','-p',String(pid),'-o','command='],{encoding:'utf8'}).trim().split(/\s+/);
      assert.equal(args.includes(flag), ignoreDefaultArgs === false);
      assert.ok(args.includes('--remote-debugging-pipe'));
      assert.ok(!args.includes('--no-sandbox'));
    } finally { await server.close(); }
  }
});

test('server options and endpoints are checked before anything starts', async () => {
  await assert.rejects(firefox.launchServer(), /only supported in Chromium/);
  await assert.rejects(chromium.launchServer({port:70000}), /port must be/);
  await assert.rejects(chromium.launchServer({host:''}), /host must be/);
  await assert.rejects(firefox.connect('ws://127.0.0.1:1/x'), /only supported in Chromium/);
  for (const endpoint of ['ws://example.com:80/x', 'http://127.0.0.1:1/x', 'ws://127.0.0.1/x', 'ws://u:p@127.0.0.1:1/x'])
    await assert.rejects(chromium.connect(endpoint), /connect only supports|Invalid URL/, endpoint);
});

test('the server guards its endpoint', native, async () => {
  const server = await chromium.launchServer();
  try {
    const endpoint = server.wsEndpoint();
    assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/[a-f\d]{32}$/);
    assert.equal(await handshake(endpoint), 101);
    assert.equal(await handshake(endpoint, {path:'/wrong'}), 400);
    assert.equal(await handshake(endpoint, {headers:{Origin:'http://127.0.0.1'}}), 403);
    assert.equal(await handshake(endpoint, {headers:{Host:'evil.example:80'}}), 403);
    const url = new URL(endpoint);
    const page = await fetch('http://' + url.host + '/json');
    assert.equal(page.status, 404);
    assert.equal(await page.text(), '');
    await assert.rejects(chromium.connect(endpoint + '-foo'), /400 Bad Request/);
    assert.ok(server.process().pid > 0);
  } finally {
    await server.close();
  }
});

test('wsPath and allowedHosts are honoured', native, async () => {
  const server = await chromium.launchServer({wsPath:'token', allowedHosts:['playwright:3000']});
  try {
    assert.match(server.wsEndpoint(), /:\d+\/token$/);
    await assert.rejects(chromium.connect(server.wsEndpoint()), /403 Forbidden/);
    const browser = await chromium.connect(server.wsEndpoint(), {headers:{Host:'playwright:3000'}});
    await browser.close();
  } finally {
    await server.close();
  }
});

test('clients have isolated contexts and leave the server running', native, async () => {
  const server = await chromium.launchServer();
  try {
    const first = await chromium.connect(server.wsEndpoint());
    const second = await chromium.connect({wsEndpoint:server.wsEndpoint()});
    assert.match(first.version(), /^\d+\./);
    assert.ok(first._guid);
    assert.equal(first._guid, second._guid);
    assert.deepEqual([first.contexts().length, second.contexts().length], [0, 0]);
    const a = await first.newPage();
    const b = await second.newPage();
    await a.setContent('<h1>first</h1>');
    await b.setContent('<h1>second</h1>' + 'x'.repeat(200000));
    assert.equal(await a.textContent('h1'), 'first');
    assert.equal(await b.textContent('h1'), 'second');
    assert.ok((await b.content()).length > 200000);
    await first.close();
    assert.equal(first.isConnected(), false);
    assert.equal(await b.evaluate(() => 6 * 7), 42);

    // A malformed frame closes only its own connection.
    const bad = new WebSocket(server.wsEndpoint());
    await once(bad, 'open');
    bad.send(']');
    await once(bad, 'close');

    const disconnected = new Promise(resolve => second.once('disconnected', resolve));
    let closes = 0;
    server.on('close', () => ++closes);
    await server.close();
    assert.equal(await disconnected, second);
    assert.equal(second.isConnected(), false);
    await assert.rejects(b.evaluate('1'), /closed/);
    assert.equal(closes, 1);
    await server.close();
  } finally {
    await server.close();
  }
});

test('close and kill report how the server ended', native, async () => {
  const closing = await chromium.launchServer();
  const closed = once(closing, 'close');
  await closing[Symbol.asyncDispose]();
  assert.deepEqual(await closed, [0, null]);

  const killed = await chromium.launchServer();
  const order = [];
  const event = new Promise(resolve => killed.on('close', (...args) => { order.push('closed'); resolve(args); }));
  await killed.kill().then(() => order.push('killed'));
  assert.deepEqual(order, ['closed', 'killed']);
  assert.deepEqual(await event, [null, 'SIGKILL']);
});

test('bind serves the same browser and removes its descriptor', native, async () => {
  const browser = await chromium.launch({args:['--remote-debugging-port=0']});
  try {
    for (const options of [{}, {host:'localhost', port:0}]) {
      const {endpoint} = await browser.bind('title', {...options, metadata:{id:1}});
      const [name] = readdirSync(registry);
      const file = join(registry, name);
      const descriptor = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(descriptor.title, 'title');
      assert.equal(descriptor.endpoint, endpoint);
      assert.equal(descriptor.browser.browserName, 'chromium');
      assert.ok(descriptor.playwrightVersion && descriptor.playwrightLib);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      if (options.port === undefined) assert.match(endpoint, /browser-[a-f\d]+\.sock$/);
      else assert.match(endpoint, /^ws:\/\/(127\.0\.0\.1|\[::1\]):\d+\/[a-f\d]{32}$/);
      await assert.rejects(browser.bind('again'), /already bound/);
      const client = await chromium.connect(endpoint);
      const page = await client.newPage();
      await page.setContent('<h1>bound</h1>');
      assert.equal(await page.textContent('h1'), 'bound');
      await client.close();
      await browser.unbind();
      assert.deepEqual(readdirSync(registry), []);
      if (options.port === undefined) assert.equal(existsSync(endpoint), false);
    }
    await browser.bind('left bound');
  } finally {
    await browser.close();
  }
  await browser.unbind();
  assert.deepEqual(readdirSync(registry), []);
});

test('bind shares a default launch over the debugging pipe', native, async () => {
  const browser = await chromium.launch();
  try {
    assert.equal(browser._cdp, undefined, 'a default launch opens no debugging port');
    for (const options of [{}, {host:'localhost', port:0}]) {
      const {endpoint} = await browser.bind('default', options);
      if (options.port === undefined) assert.match(endpoint, /browser-[a-f\d]+\.sock$/);
      else assert.match(endpoint, /^ws:\/\/(127\.0\.0\.1|\[::1\]):\d+\/[a-f\d]{32}$/);
      const client = await chromium.connect(endpoint);
      assert.match(client.version(), /^\d+\./);
      assert.equal(client.contexts().length, 0);
      const page = await client.newPage();
      await page.goto('data:text/html,<h1>over the pipe</h1>');
      assert.equal(await page.locator('h1').textContent(), 'over the pipe');
      await page.locator('h1').click();
      await client.close();
      await browser.unbind();
      assert.deepEqual(readdirSync(registry), []);
    }
    const own = await browser.newPage();
    await own.setContent('<p>host still works</p>');
    assert.equal(await own.textContent('p'), 'host still works');
  } finally {
    await browser.close();
  }
});

test('a client over the pipe has popups, routes, frames and CDP sessions', native, async t => {
  const site = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    if (request.url === '/frame') return response.end('<button onclick="this.textContent=\'clicked\'">inner</button>');
    response.end(`<iframe src="http://localhost:${site.address().port}/frame"></iframe><a target=_blank href="/popup">open</a>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const browser = await chromium.launch({args:['--site-per-process']});
  t.after(async () => { await browser.close(); site.closeAllConnections(); site.close(); });
  const {endpoint} = await browser.bind('default');
  const client = await chromium.connect(endpoint);
  const page = await client.newPage();
  await page.route('**/popup', route => route.fulfill({contentType:'text/html', body:'<h1>routed</h1>'}));
  await page.context().route('**/popup', route => route.fulfill({contentType:'text/html', body:'<h1>routed</h1>'}));
  await page.goto('http://127.0.0.1:' + site.address().port + '/');
  const button = page.frameLocator('iframe').getByRole('button');
  await button.click();
  assert.equal(await button.textContent(), 'clicked');
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('a')]);
  assert.equal(await popup.textContent('h1'), 'routed');
  const session = await page.context().newCDPSession(page);
  assert.equal((await session.send('Runtime.evaluate', {expression:'6 * 7'})).result.value, 42);
  await assert.rejects(session.send('No.suchMethod'), /wasn't found/);
  await session.detach();
  await client.close();
  const own = await browser.newPage();
  await own.setContent('<p>host still works</p>');
  assert.equal(await own.textContent('p'), 'host still works');
});

test('bound clients are isolated and their contexts end with them', native, async () => {
  const browser = await chromium.launch();
  try {
    const {endpoint} = await browser.bind('default');
    const first = await chromium.connect(endpoint);
    const second = await chromium.connect(endpoint);
    const a = await first.newPage();
    const b = await second.newPage();
    await a.setContent('<h1>first</h1>');
    await b.setContent('<h1>second</h1>' + 'x'.repeat(200000));
    assert.equal(await a.textContent('h1'), 'first');
    assert.equal(await b.textContent('h1'), 'second');
    const session = await browser.newBrowserCDPSession();
    const contexts = async () => (await session.send('Target.getBrowserContexts')).browserContextIds.length;
    const open = await contexts();
    await first.close();
    for (let i = 0; i < 100 && await contexts() !== open - 1; i++) await new Promise(done => setTimeout(done, 50));
    assert.equal(await contexts(), open - 1);
    assert.equal(await b.evaluate(() => 6 * 7), 42);
    const gone = once(second, 'disconnected');
    await browser.unbind();
    await gone;
    await session.detach();
  } finally {
    await browser.close();
  }
});

test('a bound browser can hand its own pages to an attaching client', native, async () => {
  const browser = await chromium.launch();
  try {
    const {endpoint} = await browser.bind('default');
    const empty = await chromium.connect(endpoint);
    await assert.rejects(empty._attachShared(), /does not have any contexts/);
    await empty.close();
    const page = await browser.newPage();
    await page.setContent('<title>Host page</title>');
    const client = await chromium.connect(endpoint);
    await client._attachShared();
    const [shared] = client.contexts()[0].pages();
    assert.equal(await shared.title(), 'Host page');
    await shared.evaluate(() => document.title = 'Changed');
    assert.equal(await page.title(), 'Changed');
    await client.close();
    assert.equal(await page.title(), 'Changed');
  } finally {
    await browser.close();
  }
});

test('bind is limited to Chromium', {skip:!process.env.FIREFOX, timeout:60000}, async () => {
  const browser = await firefox.launch();
  try {
    await assert.rejects(browser.bind('nope'), /only supported in Chromium/);
    await browser.unbind();
  } finally {
    await browser.close();
  }
});

test('await using closes pages, contexts and browsers', native, async () => {
  const browser = await chromium.launch();
  let context, page;
  try {
    context = await browser.newContext();
    page = await context.newPage();
    await page[Symbol.asyncDispose]();
    assert.equal(page.isClosed(), true);
    await context[Symbol.asyncDispose]();
    assert.equal(context.isClosed(), true);
    assert.equal(typeof page[Symbol.dispose], 'function');
    assert.equal(typeof context[Symbol.dispose], 'function');
  } finally {
    await browser[Symbol.asyncDispose]();
  }
  assert.equal(browser.isConnected(), false);
});

async function peer(handle) {
  const server = http.createServer((request, response) => response.writeHead(401).end('Unauthorized body'));
  if (handle) server.on('upgrade', handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

test('connect reports refused and silent servers', native, async t => {
  const sockets = [];
  const refusing = await peer((request, socket) => {
    socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 17\r\nConnection: close\r\n\r\nUnauthorized body');
  });
  const silent = await peer((request, socket) => sockets.push(socket));
  t.after(() => { for (const socket of sockets) socket.destroy(); refusing.close(); silent.close(); });
  await assert.rejects(chromium.connect('ws://127.0.0.1:' + refusing.address().port + '/x?secret=MYSECRET'), error => {
    assert.match(error.message, /<ws connecting> ws:\/\/127\.0\.0\.1:\d+\/x\n<ws error> 401 Unauthorized\nUnauthorized body/);
    assert.doesNotMatch(error.message, /MYSECRET/);
    return true;
  });
  await assert.rejects(chromium.connect('ws://127.0.0.1:' + silent.address().port + '/x', {timeout:500}),
    /Timeout 500ms exceeded/);
});
