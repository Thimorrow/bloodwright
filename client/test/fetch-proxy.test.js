import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { request } from '../api.js';
import { close, listen } from './loopback.js';

let dir;
let cert;
let key;
let httpTarget;
let httpTargetPort;
let httpsTarget;
let httpsTargetPort;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'blood-fetch-proxy-test-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'pipe' });
  key = readFileSync(keyPath);
  cert = readFileSync(certPath);

  httpTarget = http.createServer((req, res) => {
    if (req.url === '/redirect-to-proxied') {
      res.writeHead(302, { location: 'http://non-existent.test/proxied' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`http:${req.url}:${req.headers['proxy-authorization'] ?? ''}`);
  });
  httpTargetPort = await listen(httpTarget);

  httpsTarget = https.createServer({ cert, key }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`https:${req.url}:${req.headers['proxy-authorization'] ?? ''}`);
  });
  httpsTargetPort = await listen(httpsTarget);
});

after(async () => {
  await Promise.all([close(httpTarget), close(httpsTarget)]);
  rmSync(dir, { recursive: true, force: true });
});

function createTunnelProxy({ alpnCallback, expectedAuth, targetPort, onConnect } = {}) {
  const server = https.createServer({
    cert,
    key,
    ...(alpnCallback ? { ALPNCallback: alpnCallback } : {}),
  });
  server.on('connect', (req, clientSocket) => {
    const auth = req.headers['proxy-authorization'];
    onConnect?.({ url: req.url, auth });
    if (expectedAuth && auth !== expectedAuth) {
      // A CONNECT socket is no longer managed by the HTTP server. The client
      // can reset it after receiving the complete rejection instead of sending FIN.
      clientSocket.once('error', error => {
        if (error.code !== 'ECONNRESET' || !clientSocket.writableFinished) throw error;
      });
      clientSocket.end('HTTP/1.1 407 Proxy Auth Required\r\nProxy-Authenticate: Basic realm="proxy"\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const upstream = net.connect(targetPort, '127.0.0.1');
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      clientSocket.pipe(upstream).pipe(clientSocket);
    });
  });
  return server;
}

test('HTTPS proxy receives ALPN offer containing http/1.1 and rejects failed handshake', async () => {
  let offered;
  const proxy = https.createServer({
    cert,
    key,
    ALPNCallback: info => {
      offered = info.protocols;
      return undefined;
    },
  });
  const port = await listen(proxy);
  const ctx = await request.newContext({
    proxy: { server: `https://localhost:${port}` },
    ignoreHTTPSErrors: true,
  });
  try {
    await assert.rejects(() => ctx.get(`http://127.0.0.1:${httpTargetPort}/`));
    assert.ok(Array.isArray(offered), `expected ALPN protocols array, got ${offered}`);
    assert.ok(offered.includes('http/1.1'), `expected http/1.1 in ${JSON.stringify(offered)}`);
  } finally {
    await ctx.dispose();
    await close(proxy);
  }
});

test('HTTPS proxy tunnels HTTP target with http/1.1 ALPN and Proxy-Authorization', async () => {
  let offered;
  const connects = [];
  const expectedAuth = 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64');
  const proxy = createTunnelProxy({
    targetPort: httpTargetPort,
    expectedAuth,
    alpnCallback: info => {
      offered = info.protocols;
      return 'http/1.1';
    },
    onConnect: entry => connects.push(entry),
  });
  const port = await listen(proxy);
  const ctx = await request.newContext({
    proxy: { server: `https://localhost:${port}`, username: 'alice', password: 's3cr3t' },
    ignoreHTTPSErrors: true,
  });
  try {
    const res = await ctx.get('http://non-existent.test/hello');
    assert.equal(res.status(), 200);
    assert.equal(await res.text(), 'http:/hello:');
    assert.ok(offered.includes('http/1.1'));
    assert.deepEqual(connects, [{ url: 'non-existent.test:80', auth: expectedAuth }]);
  } finally {
    await ctx.dispose();
    await close(proxy);
  }
});

test('HTTPS proxy without ALPN callback tunnels HTTPS target and surfaces 407 on bad auth', async () => {
  const expectedAuth = 'Basic ' + Buffer.from('bob:pw').toString('base64');
  const proxy = createTunnelProxy({ targetPort: httpsTargetPort, expectedAuth });
  const port = await listen(proxy);

  const authed = await request.newContext({
    proxy: { server: `https://localhost:${port}`, username: 'bob', password: 'pw' },
    ignoreHTTPSErrors: true,
  });
  const anon = await request.newContext({
    proxy: { server: `https://localhost:${port}` },
    ignoreHTTPSErrors: true,
  });
  try {
    const ok = await authed.get(`https://localhost:${httpsTargetPort}/secure`);
    assert.equal(ok.status(), 200);
    assert.equal(await ok.text(), 'https:/secure:');

    const denied = await anon.get(`https://localhost:${httpsTargetPort}/secure`);
    assert.equal(denied.status(), 407);
  } finally {
    await authed.dispose();
    await anon.dispose();
    await close(proxy);
  }
});

test('HTTPS proxy rejects untrusted certificate when ignoreHTTPSErrors is false', async () => {
  const proxy = createTunnelProxy({ targetPort: httpTargetPort });
  const port = await listen(proxy);
  const ctx = await request.newContext({
    proxy: { server: `https://localhost:${port}` },
    ignoreHTTPSErrors: false,
  });
  try {
    await assert.rejects(() => ctx.get('http://non-existent.test/'));
  } finally {
    await ctx.dispose();
    await close(proxy);
  }
});

test('HTTPS proxy bypass applies per redirect hop', async () => {
  const connects = [];
  const proxy = createTunnelProxy({
    targetPort: httpTargetPort,
    onConnect: entry => connects.push(entry),
  });
  const port = await listen(proxy);
  const ctx = await request.newContext({
    proxy: { server: `https://localhost:${port}`, bypass: '127.0.0.1' },
    ignoreHTTPSErrors: true,
  });
  try {
    const res = await ctx.get(`http://127.0.0.1:${httpTargetPort}/redirect-to-proxied`);
    assert.equal(res.status(), 200);
    assert.equal(await res.text(), 'http:/proxied:');
    assert.equal(connects.length, 1);
    assert.equal(connects[0].url, 'non-existent.test:80');
  } finally {
    await ctx.dispose();
    await close(proxy);
  }
});
