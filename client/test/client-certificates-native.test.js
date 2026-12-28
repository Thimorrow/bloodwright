import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHTTP } from 'node:http';
import { createSecureServer } from 'node:http2';
import { createServer as createHTTPS } from 'node:https';
import { connect, createServer as createSocket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import * as engines from '../index.js';
import { offeredProtocols, openCertificateProxy } from '../client-certificates.js';
import { createLocalCertificate } from '../local-certificate.js';
import { bypassesProxy, connectThrough, environmentProxy, take } from '../proxy-connect.js';

// Every certificate is made for this run and deleted afterwards. All servers
// listen on loopback addresses.
let dir, tls, alice;
const pem = name => readFileSync(join(dir, name));
const names = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
const environment = Object.fromEntries(names.map(name => [name, process.env[name]]));

before(() => {
  for (const name of names) delete process.env[name];
  dir = mkdtempSync(join(tmpdir(), 'blood-cc-native-'));
  const openssl = (...args) => execFileSync('openssl', args, {cwd:dir, stdio:'pipe'});
  // Valid for localhost only, so that 127.0.0.1 is a name mismatch.
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.pem', '-days', '2',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'alice.key', '-out', 'alice.csr', '-subj', '/CN=Alice');
  openssl('x509', '-req', '-in', 'alice.csr', '-CA', 'server.pem', '-CAkey', 'server.key', '-CAcreateserial', '-out', 'alice.pem', '-days', '2');
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'bob.key', '-out', 'bob.pem', '-days', '2', '-subj', '/CN=Bob');
  tls = {key:pem('server.key'), cert:pem('server.pem'), ca:[pem('server.pem')], requestCert:true, rejectUnauthorized:false};
  alice = origin => ({origin, certPath:join(dir, 'alice.pem'), keyPath:join(dir, 'alice.key')});
});
after(() => {
  rmSync(dir, {recursive:true, force:true});
  for (const name of names) if (environment[name] !== undefined) process.env[name] = environment[name];
});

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

// Shows the name in the client certificate as the page title.
async function site(t, handler, create = createHTTPS) {
  const requests = [];
  const port = await listen(t, create(tls, (req, res) => {
    const user = req.socket.getPeerCertificate().subject?.CN ?? 'nobody';
    if (!req.url.endsWith('/favicon.ico')) requests.push({url:req.url, user});
    if (handler?.(req, res, user)) return;
    res.writeHead(200, {'content-type':'text/html', 'cache-control':'no-store', 'access-control-allow-origin':'*'});
    res.end('<title>' + user + '</title>');
  }));
  return {port, requests, origin:'https://localhost:' + port};
}

async function start(t, name, options) {
  const browser = await engines[name].launch(options);
  t.after(() => browser.close());
  return browser;
}

async function visit(context, url) {
  const page = await context.newPage();
  const response = await page.goto(url);
  return {page, status:response.status(), title:await page.title(), text:await page.locator('body').textContent()};
}

function reachable(port) {
  return new Promise(resolve => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

test('bypass lists and proxy variables', () => {
  assert(bypassesProxy('a.test', 'x.test, A.test') && bypassesProxy('b.a.test', '.a.test') && bypassesProxy('b.a.test', 'a.test'));
  assert(!bypassesProxy('ba.test', 'a.test') && !bypassesProxy('a.test', ' , ') && !bypassesProxy('a.test', undefined));
  const proxy = (host, env) => environmentProxy(host, 443, env)?.server;
  assert.equal(proxy('a.test', {}), undefined);
  assert.equal(proxy('a.test', {HTTP_PROXY:'http://p.test'}), undefined);
  assert.equal(proxy('a.test', {ALL_PROXY:'socks5://p.test:1'}), 'socks5://p.test:1');
  assert.equal(proxy('a.test', {HTTPS_PROXY:'p.test:3128', ALL_PROXY:'http://q.test'}), 'http://p.test:3128');
  for (const [list, direct] of [['*', true], ['a.test', true], ['.test', true], ['*.test', true], ['a.test:443', true], ['a.test:8443', false], ['b.test', false], ['test', false]])
    assert.equal(proxy('a.test', {HTTPS_PROXY:'http://p.test', NO_PROXY:'other,' + list}), direct ? undefined : 'http://p.test', list);
  assert.deepEqual(environmentProxy('a.test', 443, {https_proxy:'http://us%40er:p%3Aw@p.test:1'}), {server:'http://p.test:1', username:'us@er', password:'p:w'});
});

test('the local certificate is self-signed, names no host and is never repeated', () => {
  const [first, second] = [createLocalCertificate(), createLocalCertificate()].map(({cert}) => new X509Certificate(cert));
  assert(first.verify(first.publicKey));
  assert.equal(first.subjectAltName, undefined);
  assert(new Date(first.validFrom) < new Date() && new Date(first.validTo) > new Date());
  assert.notEqual(first.fingerprint256, second.fingerprint256);
});

test('damaged ClientHello messages offer no protocols', () => {
  const alpn = Buffer.from('0010000e000c02683208687474702f312e31', 'hex');
  const body = Buffer.concat([Buffer.alloc(34), Buffer.from([0, 0, 2, 0x13, 1, 1, 0, 0, alpn.length]), alpn]);
  const record = Buffer.concat([Buffer.from([0x16, 3, 1, 0, body.length + 4, 1, 0, 0, body.length]), body]);
  assert.deepEqual(offeredProtocols(record), ['h2', 'http/1.1']);
  for (let size = 0; size < record.length; size++) assert.equal(offeredProtocols(record.subarray(0, size)), undefined, 'size ' + size);
});

test('SOCKS proxies get names and addresses in their own format', async t => {
  const seen = [];
  const port = await listen(t, createSocket(async socket => {
    const [version, second] = await take(socket, 2);
    if (version === 5) {
      await take(socket, second);
      socket.write(Buffer.from([5, 0]));
      const [, , , type] = await take(socket, 4);
      const size = type === 3 ? (await take(socket, 1))[0] : type === 1 ? 4 : 16;
      seen.push([5, type, (await take(socket, size + 2)).toString('hex')]);
      // Answer with a name and send the first data in the same packet.
      socket.end(Buffer.from('050000030161' + '0000' + '6f6b', 'hex'));
    } else {
      seen.push([4, 0, (await take(socket, 7)).toString('hex')]);
      if (seen.at(-1)[2].endsWith('0000000100')) {
        let name = '';
        for (let byte; (byte = (await take(socket, 1))[0]);) name += String.fromCharCode(byte);
        seen.at(-1).push(name);
      }
      socket.end(Buffer.from('005a000000000000' + '6f6b', 'hex'));
    }
  }));
  for (const [server, host] of [['socks5', 'a.test'], ['socks5', '127.0.0.1'], ['socks5', '::ffff:1.2.3.4'], ['socks4', 'a.test'], ['socks4', '127.0.0.1']]) {
    const socket = await connectThrough({server:server + '://127.0.0.1:' + port}, host, 443);
    assert.equal((await take(socket, 2)).toString(), 'ok');
    socket.destroy();
  }
  assert.deepEqual(seen, [
    [5, 3, '612e74657374' + '01bb'], [5, 1, '7f00000101bb'], [5, 4, '00000000000000000000ffff01020304' + '01bb'],
    [4, 0, '01bb0000000100', 'a.test'], [4, 0, '01bb7f00000100'],
  ]);
});

test('the certificate proxy listens on 127.0.0.1 until it is closed', async t => {
  assert.equal(await openCertificateProxy({}), undefined);
  assert.equal(await openCertificateProxy({clientCertificates:[]}), undefined);
  await assert.rejects(openCertificateProxy({clientCertificates:[{origin:'https://a.test', cert:Buffer.from('x'), key:Buffer.from('y')}]}), /Failed to load client certificate/);
  const proxy = await openCertificateProxy({clientCertificates:[alice('https://a.test')]});
  t.after(() => proxy.close());
  const {server, port} = proxy.settings('firefox');
  assert.equal(server, 'socks5://127.0.0.1:' + port);
  // Other SOCKS versions, commands and login methods are refused.
  for (const [bytes, answer] of [['0401', ''], ['050102', '05ff'], ['050100' + '050200017f0000010001', '0500' + '05070001000000000000']]) {
    const socket = connect(port, '127.0.0.1');
    socket.write(Buffer.from(bytes, 'hex'));
    const chunks = [];
    for await (const chunk of socket) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString('hex'), answer);
  }
  const open = connect(port, '127.0.0.1');
  await once(open, 'connect');
  open.write(Buffer.from('050100', 'hex'));
  await once(open, 'data');
  open.on('error', () => {});
  proxy.close();
  await once(open, 'close');
  assert.equal(await reachable(port), false);
});

test('persistent contexts refuse to go around the certificate proxy', async () => {
  await assert.rejects(engines.chromium.launchPersistentContext('', {args:['--no-proxy-server'], clientCertificates:[alice('https://a.test')]}),
    /cannot be used with --no-proxy-server/);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:60000};

  if (name === 'webkit' && process.platform === 'darwin') {
    test('macOS WebKit rejects client certificates before any browser request', options, async t => {
      const own = await site(t);
      const browser = await start(t, name);
      for (const ignoreHTTPSErrors of [true, false])
        await assert.rejects(browser.newContext({ignoreHTTPSErrors, clientCertificates:[alice(own.origin)]}),
          /WebKit on macOS can bypass the client certificate proxy/);
      assert.equal(browser.contexts().length, 0);
      assert.deepEqual(own.requests, []);
    });
    continue;
  }

  test(name + ' sends a certificate only to its origin', options, async t => {
    const other = await site(t);
    const own = await site(t, (req, res) => req.url === '/leave' && res.writeHead(302, {location:other.origin + '/redirected'}).end());
    const browser = await start(t, name);
    const context = await browser.newContext({ignoreHTTPSErrors:true, clientCertificates:[alice(own.origin)]});
    const {page, title} = await visit(context, own.origin);
    assert.equal(title, 'Alice');
    assert.match(await page.evaluate(url => fetch(url).then(r => r.text()), other.origin + '/fetched'), /nobody/);
    const popup = page.waitForEvent('popup');
    await page.evaluate(url => { window.open(url); }, own.origin + '/popup');
    await (await popup).waitForLoadState();
    await page.goto(own.origin + '/leave');
    assert.equal(await page.title(), 'nobody');
    assert.deepEqual(own.requests, [{url:'/', user:'Alice'}, {url:'/popup', user:'Alice'}, {url:'/leave', user:'Alice'}]);
    assert.deepEqual(other.requests, [{url:'/fetched', user:'nobody'}, {url:'/redirected', user:'nobody'}]);

    // A neighbour in the same browser neither has the certificate nor the relaxed checks.
    const neighbour = await browser.newContext({ignoreHTTPSErrors:true});
    assert.equal((await visit(neighbour, own.origin)).title, 'nobody');
    const strict = await (await browser.newContext()).newPage();
    await assert.rejects(strict.goto(own.origin), /cert|SSL|TLS|ISSUER/i);
    const port = context._certificates.settings(name).port;
    await context.close();
    assert.equal(await reachable(port), false);
  });

  test(name + ' never reaches a server that fails verification', options, async t => {
    const own = await site(t);
    const saved = getCACertificates('default');
    t.after(() => setDefaultCACertificates(saved));
    const browser = await start(t, name);
    const context = await browser.newContext({clientCertificates:[alice(own.origin), alice('https://127.0.0.1:' + own.port)]});
    const unknown = await visit(context, own.origin);
    assert.equal(unknown.status, 503);
    assert.match(unknown.text, /Playwright client-certificate error: self-signed certificate/);
    await assert.rejects(context.request.get(own.origin), /certificate/i);
    assert.deepEqual(own.requests, []);

    // With the right authority, only the matching name is accepted.
    setDefaultCACertificates([pem('server.pem').toString()]);
    const trusted = await browser.newContext({clientCertificates:[alice(own.origin), alice('https://127.0.0.1:' + own.port)]});
    assert.equal((await visit(trusted, own.origin)).title, 'Alice');
    const mismatch = await visit(trusted, 'https://127.0.0.1:' + own.port + '/mismatch');
    assert.equal(mismatch.status, 503);
    assert.match(mismatch.text, /does not match certificate/);
    assert.deepEqual(own.requests, [{url:'/', user:'Alice'}]);
  });

  test(name + ' moves large bodies and WebSocket frames unchanged', options, async t => {
    const payload = Buffer.alloc(3_000_000, 'client certificates ');
    const own = await site(t, (req, res) => {
      if (req.url !== '/echo') return false;
      req.pipe(res);
      return true;
    });
    const secure = createHTTPS(tls);
    secure.on('upgrade', (req, socket) => {
      const key = execFileSync('openssl', ['dgst', '-sha1', '-binary'], {input:req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'}).toString('base64');
      const user = Buffer.from(req.socket.getPeerCertificate().subject?.CN ?? 'nobody');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n');
      socket.write(Buffer.concat([Buffer.from([0x81, user.length]), user]));
    });
    const wsPort = await listen(t, secure);
    const browser = await start(t, name);
    const context = await browser.newContext({ignoreHTTPSErrors:true, clientCertificates:[alice(own.origin), alice('https://localhost:' + wsPort)]});
    const {page} = await visit(context, own.origin);
    assert.equal(await page.evaluate(async size => {
      const text = 'client certificates '.repeat(size / 20);
      return await (await fetch('/echo', {method:'POST', body:text})).text() === text;
    }, payload.length), true);
    assert.equal(await page.evaluate(url => new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.onmessage = event => resolve(event.data);
      socket.onerror = () => reject(Error('WebSocket failed'));
    }), 'wss://localhost:' + wsPort), 'Alice');
  });

  test(name + ' uses the caller\'s proxy with its login and never goes around it', options, async t => {
    const own = await site(t);
    const seen = [];
    const server = createHTTP();
    server.on('connect', (req, socket) => {
      const auth = req.headers['proxy-authorization'];
      seen.push([req.url, auth && Buffer.from(auth.slice(6), 'base64').toString()]);
      if (!auth) return socket.end('HTTP/1.1 407 Denied\r\nContent-Length: 0\r\n\r\n');
      const target = connect(own.port, 'localhost', () => {
        socket.write('HTTP/1.1 200 OK\r\n\r\n');
        socket.pipe(target).pipe(socket);
      });
      target.on('error', () => socket.destroy());
      socket.on('error', () => target.destroy());
    });
    const proxy = {server:'127.0.0.1:' + await listen(t, server)};
    const certificates = {ignoreHTTPSErrors:true, clientCertificates:[alice('https://app.test')]};
    const browser = await start(t, name);
    const context = await browser.newContext({...certificates, proxy:{...proxy, username:'user', password:'pa:ss'}});
    assert.equal((await visit(context, 'https://app.test/')).title, 'Alice');
    assert.deepEqual([...new Set(seen.map(String))], ['app.test:443,user:pa:ss']);
    // The login is for the proxy only.
    assert.equal(own.requests.length, 1);

    const denied = await (await browser.newContext({...certificates, clientCertificates:[alice(own.origin)], proxy})).newPage();
    await assert.rejects(denied.goto(own.origin));
    assert.equal(own.requests.length, 1);
  });

  test(name + ' shows why a server rejected the certificate after the handshake', options, async t => {
    for (const protocol of ['h2', 'http/1.1']) {
      const free = createSocket();
      free.listen(0, '127.0.0.1');
      await once(free, 'listening');
      const {port} = free.address();
      await new Promise(resolve => free.close(resolve));
      const server = spawn('openssl', ['s_server', '-accept', '127.0.0.1:' + port, '-cert', 'server.pem', '-key', 'server.key', '-CAfile', 'server.pem',
        '-Verify', '1', '-verify_return_error', '-tls1_3', '-alpn', protocol, '-quiet'], {cwd:dir, stdio:['pipe', 'ignore', 'ignore']});
      t.after(() => server.kill('SIGKILL'));
      for (let i = 0; !await reachable(port); i++) {
        assert(i < 100, 'openssl s_server did not start');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const browser = await start(t, name);
      const origin = 'https://127.0.0.1:' + port;
      const context = await browser.newContext({ignoreHTTPSErrors:true,
        clientCertificates:[{origin, cert:pem('bob.pem'), key:pem('bob.key')}]});
      const {status, text} = await visit(context, origin);
      assert.equal(status, 503, protocol);
      assert.match(text, /Playwright client-certificate error: .*(alert|unknown ca|certificate)/i);
      server.kill('SIGKILL');
    }
  });
}

test('chromium keeps loopback hosts on the certificate proxy', {skip:!process.env.CHROMIUM, timeout:60000}, async t => {
  const own = await site(t);
  // The variable restores Chromium's own direct connections to loopback hosts.
  const browser = await start(t, 'chromium', {args:['--no-proxy-server'], env:{...process.env, PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK:'1'}});
  const strict = await browser.newContext({clientCertificates:[alice(own.origin)]});
  assert.equal((await visit(strict, own.origin)).status, 503);
  assert.deepEqual(own.requests, []);
});

test('chromium keeps HTTP/2 on both sides', {skip:!process.env.CHROMIUM, timeout:60000}, async t => {
  const own = await site(t, undefined, createSecureServer);
  const browser = await start(t, 'chromium');
  const context = await browser.newContext({ignoreHTTPSErrors:true, clientCertificates:[alice(own.origin)]});
  const {page, title} = await visit(context, own.origin);
  assert.equal(title, 'Alice');
  assert.equal(await page.evaluate(() => performance.getEntriesByType('navigation')[0].nextHopProtocol), 'h2');
});

test('chromium persistent contexts close their certificate proxy and keep the caller\'s', {skip:!process.env.CHROMIUM, timeout:60000}, async t => {
  const own = await site(t);
  const options = {ignoreHTTPSErrors:true, clientCertificates:[alice(own.origin)]};
  const context = await engines.chromium.launchPersistentContext('', options);
  t.after(() => context.close());
  assert.equal((await visit(context, own.origin)).title, 'Alice');
  const {port} = context._certificates.settings('chromium');
  await context.close();
  assert.equal(await reachable(port), false);

  // Nothing listens on that port any more. There is no direct connection instead.
  const proxied = await engines.chromium.launchPersistentContext('', {...options, proxy:{server:'127.0.0.1:' + port}});
  t.after(() => proxied.close());
  await assert.rejects(visit(proxied, own.origin), /ERR_SOCKS_CONNECTION_FAILED/);
  assert.equal(own.requests.length, 1);
});
