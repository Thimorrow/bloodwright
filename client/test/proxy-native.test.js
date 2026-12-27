import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createSocket } from 'node:net';
import { test } from 'node:test';
import * as engines from '../index.js';
import { driverProxy, launchProxy, normalizeProxySettings } from '../proxy.js';

// All servers listen on 127.0.0.1. The .test names never resolve, so a page
// from such a host can only have come from the proxy.
async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server.address().port;
}

async function origin(t) {
  const requests = [];
  const port = await listen(t, createServer((req, res) => {
    requests.push({url:req.url, headers:req.headers});
    if (req.url === '/private') return res.writeHead(401, {'www-authenticate':'Basic realm="site"'}).end('no');
    res.writeHead(200, {'content-type':'text/html', 'cache-control':'no-store'}).end('<title>origin</title>');
  }));
  return {port, requests, base:'http://127.0.0.1:' + port};
}

// Answers plain requests itself and connects every tunnel to itself, too.
async function httpProxy(t, name, login) {
  const seen = [];
  const expected = login && 'Basic ' + Buffer.from(login).toString('base64');
  const server = createServer((req, res) => {
    const auth = req.headers['proxy-authorization'];
    const tunneled = req.url.startsWith('/');
    // Firefox on macOS also looks for an automatic proxy configuration.
    if (!req.url.endsWith('/favicon.ico') && req.url !== 'http://wpad/wpad.dat') seen.push({url:tunneled ? 'http://' + req.headers.host + req.url : req.url, auth, tunneled});
    if (expected && !tunneled && auth !== expected)
      return res.writeHead(407, {'proxy-authenticate':'Basic realm="proxy"'}).end();
    if (req.url.endsWith('/private')) return res.writeHead(401, {'www-authenticate':'Basic realm="site"'}).end('no');
    if (req.url.endsWith('/leave')) return res.writeHead(302, {location:req.headers['x-target']}).end();
    res.writeHead(200, {'content-type':'text/html', 'cache-control':'no-store'}).end('<title>' + name + '</title>');
  });
  server.on('connect', (req, socket) => {
    const auth = req.headers['proxy-authorization'];
    seen.push({connect:req.url, auth});
    if (expected && auth !== expected)
      return socket.end('HTTP/1.1 407 Denied\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\n\r\n');
    socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
    server.emit('connection', socket);
  });
  const port = await listen(t, server);
  return {server:'127.0.0.1:' + port, seen, urls:() => seen.filter(r => r.url && !r.tunneled).map(r => r.url)};
}

async function socksProxy(t) {
  const hosts = [];
  const port = await listen(t, createSocket(async socket => {
    const chunks = socket[Symbol.asyncIterator]();
    let buffer = Buffer.alloc(0);
    const read = async size => {
      while (buffer.length < size) {
        const {value, done} = await chunks.next();
        if (done) throw Error('closed');
        buffer = Buffer.concat([buffer, value]);
      }
      const head = buffer.subarray(0, size);
      buffer = buffer.subarray(size);
      return head;
    };
    try {
      const [, methods] = await read(2);
      await read(methods);
      socket.write(Buffer.from([5, 0]));
      const [, , , type] = await read(4);
      const size = type === 3 ? (await read(1))[0] : type === 1 ? 4 : 16;
      const address = await read(size);
      const target = await read(2);
      hosts.push((type === 3 ? address.toString() : [...address].join('.')) + ':' + target.readUInt16BE());
      socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
      await read(1);
      socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 20\r\nConnection: close\r\n\r\n<title>socks</title>');
    } catch { socket.destroy(); }
  }));
  return {server:'socks5://127.0.0.1:' + port, hosts};
}

async function titleOf(target, url) {
  const page = await target.newPage();
  await page.goto(url);
  return page.title();
}

test('proxy settings are normalized like in Playwright', () => {
  const server = value => normalizeProxySettings({server:value}).server;
  assert.equal(server('localhost:3128'), 'http://localhost:3128');
  assert.equal(server('127.0.0.1:3128'), 'http://127.0.0.1:3128');
  assert.equal(server('[0:0:0:0:0:0:0:1]:3128'), 'http://[::1]:3128');
  assert.equal(server('socks5://proxy.test:1080/path'), 'socks5://proxy.test:1080');
  assert.equal(normalizeProxySettings({server:'a.test', bypass:' x.test , .y.test'}).bypass, 'x.test,.y.test');
  assert.equal(normalizeProxySettings(undefined), undefined);
  assert.equal(launchProxy({server:'per-context'}), undefined);
  assert.equal(launchProxy({server:'http://per-context'}), undefined);
  assert.deepEqual([driverProxy({server:'http://a.test'}).port, driverProxy({server:'https://a.test'}).port], [80, 443]);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:60000};

  test(name + ' sends launch and context requests to their own proxies', options, async t => {
    const site = await origin(t);
    const [shared, first, second] = await Promise.all(['shared', 'first', 'second'].map(label => httpProxy(t, label)));
    const browser = await engines[name].launch({proxy:{server:shared.server, bypass:'127.0.0.1'}});
    t.after(() => browser.close());
    const plain = await browser.newContext();
    // A prepared context without a proxy must not be reused for these.
    const one = await browser.newContext({proxy:{server:first.server}});
    const two = await browser.newContext({proxy:{server:'http://' + second.server, bypass:'127.0.0.1, .direct.test'}});

    assert.equal(one.browser(), browser);
    assert.deepEqual(browser.contexts(), [plain, one, two]);
    assert.equal(await titleOf(plain, 'http://a.test/plain'), 'shared');
    assert.equal(await titleOf(one, 'http://a.test/one'), 'first');
    assert.equal(await titleOf(two, 'http://a.test/two'), 'second');
    assert.equal(await titleOf(one, 'http://a.test/again'), 'first');
    assert.equal(await titleOf(await browser.newContext(), 'http://a.test/later'), 'shared');
    assert.deepEqual(shared.urls(), ['http://a.test/plain', 'http://a.test/later']);
    assert.deepEqual(first.urls(), ['http://a.test/one', 'http://a.test/again']);
    assert.deepEqual(second.urls(), ['http://a.test/two']);

    // Loopback goes to the proxy unless the list says otherwise.
    // WebKit on macOS exempts it as soon as the browser has any bypass list.
    assert.equal(await titleOf(one, site.base + '/proxied'), name === 'webkit' && process.platform === 'darwin' ? 'origin' : 'first');
    assert.equal(await titleOf(two, site.base + '/direct'), 'origin');
    assert.equal(await titleOf(plain, site.base + '/direct'), 'origin');
    await assert.rejects(titleOf(two, 'http://b.direct.test/'));
    assert.deepEqual(second.urls(), ['http://a.test/two']);

    const page = await browser.newPage({proxy:{server:first.server}});
    await page.goto('http://a.test/page');
    assert.equal(await page.title(), 'first');
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/popup'); })]);
    await popup.waitForLoadState();
    assert.equal(await popup.title(), 'first');
    await one.close();
    assert.equal(browser.contexts().includes(one), false);
    assert.ok(browser.isConnected());
    assert.equal(await titleOf(two, 'http://a.test/after-close'), 'second');
  });

  test(name + ' answers proxy challenges with the credentials of the context', options, async t => {
    const site = await origin(t);
    const [shared, own] = await Promise.all([httpProxy(t, 'shared', 'browser:one'), httpProxy(t, 'own', 'context:')]);
    const browser = await engines[name].launch({
      proxy:{server:shared.server, bypass:'127.0.0.1', username:'browser', password:'one'}});
    t.after(() => browser.close());
    const plain = await browser.newContext();
    const context = await browser.newContext({proxy:{server:own.server, bypass:'127.0.0.1', username:'context', password:''}});
    await titleOf(context, site.base + '/before');
    if (name !== 'webkit' || process.platform !== 'darwin') assert.equal(site.requests[0].headers['proxy-authorization'], undefined);
    assert.equal(await titleOf(plain, 'http://a.test/'), 'shared');
    assert.equal(await titleOf(context, 'http://a.test/'), 'own');
    assert.equal(await titleOf(plain, 'http://b.test/'), 'shared');

    // Neither the website's challenge nor a direct request gets them. WebKit's
    // network library, however, adds the header to direct requests once the
    // proxy has asked for it. The original driver has the same behavior.
    const page = await context.newPage();
    assert.equal((await page.goto('http://a.test/private')).status(), 401);
    assert.equal((await page.goto(site.base + '/private')).status(), 401);
    await page.goto(site.base + '/direct');
    for (const {headers} of site.requests) {
      assert.equal(headers.authorization, undefined);
      if (name !== 'webkit') assert.equal(headers['proxy-authorization'], undefined);
    }

    // Routing shares the interception of authentication in Chromium.
    await page.route('**/routed', route => route.continue());
    await page.goto('http://c.test/routed');
    assert.equal(await page.title(), 'own');
    await page.unroute('**/routed');
    await page.goto('http://d.test/');
    assert.equal(await page.title(), 'own');

    // A proxy of its own also replaces the browser's credentials.
    const anonymous = await browser.newContext({proxy:{server:shared.server}});
    const refused = await anonymous.newPage();
    const response = await refused.goto('http://a.test/refused').catch(() => null);
    assert.ok(!response || response.status() === 407);
    const rejected = await browser.newContext({proxy:{server:shared.server, username:'browser', password:'wrong'}});
    const wrong = await (await rejected.newPage()).goto('http://a.test/wrong').catch(() => null);
    assert.ok(!wrong || wrong.status() === 407);
  });

  test(name + ' context requests use the proxy of their context', options, async t => {
    const site = await origin(t);
    const [shared, own] = await Promise.all([httpProxy(t, 'shared', 'user:pass:word'), httpProxy(t, 'own')]);
    const browser = await engines[name].launch({proxy:{server:shared.server, username:'user', password:'pass:word'}});
    t.after(() => browser.close());
    const plain = await browser.newContext();
    const response = await plain.request.get('http://a.test/api');
    assert.equal(await response.text(), '<title>shared</title>');
    assert.equal(shared.seen[0].connect, 'a.test:80');
    assert.deepEqual(shared.seen[1], {url:'http://a.test/api', auth:undefined, tunneled:true});

    const context = await browser.newContext({proxy:{server:own.server, bypass:'127.0.0.1'}});
    const page = await context.newPage();
    assert.equal(await (await page.request.post('http://b.test/api', {data:'x'})).text(), '<title>own</title>');
    assert.equal(await (await page.request.get(site.base + '/api')).text(), '<title>origin</title>');
    // The bypass list applies to each redirect target.
    const moved = await page.request.get('http://b.test/leave', {headers:{'x-target':site.base + '/moved'}});
    assert.equal(moved.url(), site.base + '/moved');
    assert.equal(own.seen.filter(r => r.connect).length, 2);

    const rejected = await browser.newContext({proxy:{server:shared.server}});
    assert.equal((await rejected.request.get('http://a.test/')).status(), 407);
    const gone = await browser.newContext({proxy:{server:'127.0.0.1:1'}});
    await assert.rejects(gone.request.get(site.base + '/unreachable'), {code:'ECONNREFUSED'});
    assert.ok(!site.requests.some(r => r.url === '/unreachable'));
    assert.ok(site.requests.every(r => !r.headers['proxy-authorization']));
  });

  test(name + ' uses SOCKS5 proxies and leaves name resolution to them', options, async t => {
    const socks = await socksProxy(t);
    const browser = await engines[name].launch({proxy:{server:socks.server}});
    t.after(() => browser.close());
    assert.equal(await titleOf(browser, 'http://a.test/'), 'socks');
    const context = await browser.newContext({proxy:{server:socks.server}});
    assert.equal(await titleOf(context, 'http://b.test:81/'), 'socks');
    assert.equal(await (await context.request.get('http://c.test/')).text(), '<title>socks</title>');
    for (const host of ['a.test:80', 'b.test:81', 'c.test:80']) assert.ok(socks.hosts.includes(host), host);
  });

  test(name + ' rejects invalid proxy options and never falls back to a direct connection', options, async t => {
    const type = engines[name];
    const site = await origin(t);
    const browser = await type.launch();
    t.after(() => browser.close());
    const cases = [
      [{server:123}, /proxy\.server: expected string, got number/],
      [{}, /proxy\.server: expected string, got undefined/],
      [{server:'a.test', bypass:['b.test']}, /proxy\.bypass: expected string, got object/],
      [null, /proxy: expected object, got null/],
      [{server:'socks5://a.test:1', username:'u', password:'p'}, /Browser does not support socks5 proxy authentication/],
      [{server:'socks4://a.test:1', username:'u'}, /Socks4 proxy protocol does not support authentication/],
      [{server:''}, /Invalid URL/],
    ];
    for (const [proxy, message] of cases) {
      await assert.rejects(async () => type.launch({proxy}), message);
      await assert.rejects(async () => browser.newContext({proxy}), message);
      await assert.rejects(async () => browser.newPage({proxy}), message);
    }
    assert.equal(browser.contexts().length, 0);
    const context = await browser.newContext({proxy:{server:'127.0.0.1:1'}});
    await assert.rejects(titleOf(context, site.base + '/fallback'));
    assert.equal(site.requests.length, 0);
    assert.equal(await titleOf(browser, site.base + '/'), 'origin');
  });
}

test('chromium persistent contexts use the launch proxy', {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
  const proxy = await httpProxy(t, 'persistent', 'user:secret');
  await assert.rejects(engines.chromium.launchPersistentContext('', {proxy:{server:'socks5://a.test:1', username:'u'}}),
    /Browser does not support socks5 proxy authentication/);
  const context = await engines.chromium.launchPersistentContext('', {proxy:{server:proxy.server, username:'user', password:'secret'}});
  t.after(() => context.close());
  const [page] = context.pages();
  await page.goto('http://a.test/');
  assert.equal(await page.title(), 'persistent');
  assert.equal(await (await context.request.get('http://b.test/')).text(), '<title>persistent</title>');
});

test('chromium authenticates a proxied frame below a direct page', {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
  const proxy = await httpProxy(t, 'frame', 'user:secret');
  const site = await origin(t);
  const browser = await engines.chromium.launch({args:['--site-per-process']});
  t.after(() => browser.close());
  const page = await browser.newPage({proxy:{server:proxy.server, bypass:'127.0.0.1', username:'user', password:'secret'}});
  await page.goto(site.base);
  await page.setContent('<iframe src="http://a.test/frame"></iframe>');
  assert.ok(proxy.seen.some(r => r.url === 'http://a.test/frame' && r.auth));
});

test('connecting to a browser refuses a proxy', async () => {
  await assert.rejects(async () => engines.chromium.connectOverCDP('http://127.0.0.1:1', {proxy:{server:'a.test'}}), /does not support a proxy/);
});

test('standalone requests use a proxy', async t => {
  const proxy = await httpProxy(t, 'api', 'user:secret');
  const context = await engines.request.newContext({proxy:{server:proxy.server, username:'user', password:'secret'}});
  t.after(() => context.dispose());
  const response = await context.get('http://a.test/');
  assert.equal(await response.text(), '<title>api</title>');
  assert.equal(await response.securityDetails(), null);
  await assert.rejects(engines.request.newContext({proxy:{server:'socks4://a.test:1', password:'p'}}), /Socks4 proxy/);
});
