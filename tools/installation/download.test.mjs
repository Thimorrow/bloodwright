import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { download } from './download.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'download-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'browser.zip');
  const logs = [], warnings = [];
  const options = { env: {}, log: s => logs.push(s), warn: s => warnings.push(s), timeout: 1000 };
  return { dir, file, logs, warnings, options };
}

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  return `${server instanceof https.Server ? 'https' : 'http'}://127.0.0.1:${server.address().port}`;
}

test('rotates mirrors, follows open redirect and resets idle timeout on data', async t => {
  const { file, options, logs, warnings } = await fixture(t);
  const base = await listen(t, http.createServer((req, res) => {
    if (req.url === '/bad')
      return res.writeHead(503).end();
    if (req.url === '/redirect')
      return res.writeHead(307, { location: '/archive' }).flushHeaders();
    res.writeHead(200, { 'content-length': 10 });
    const timer = setInterval(() => res.write('a'), 40);
    res.on('close', () => clearInterval(timer));
  }));
  const result = await download([base + '/bad', base + '/redirect'], file, {
    ...options, timeout: 200, env: { DEBUG: 'pw:install', HTTP_PROXY: 'unused' },
    title: 'Chrome (playwright chromium v1260)',
  });
  assert.deepEqual(result, { attempt: 2, bytes: 10, total: 10, chunked: false, url: base + '/archive' });
  assert.equal(await readFile(file, 'utf8'), 'aaaaaaaaaa');
  assert.match(warnings[0], /503/);
  assert.match(logs.join('\n'), /100% of/);
  assert.match(logs.at(-1), /pw:install SUCCESS downloading Chrome/);
});

test('accepts chunked data and suppresses progress with either switch', async t => {
  const { file, options, logs } = await fixture(t);
  const base = await listen(t, http.createServer((req, res) => {
    res.write('abc');
    res.end('def');
  }));
  for (const settings of [{ noProgress: true }, { env: { PLAYWRIGHT_DOWNLOAD_NO_PROGRESS: '1' } }]) {
    const result = await download(base, file, { ...options, ...settings });
    assert.equal(result.chunked, true);
    assert.equal(await readFile(file, 'utf8'), 'abcdef');
  }
  assert.equal(logs.length, 2);
});

for (const mode of ['truncated', 'stalled', 'no headers', 'chunked overflow', 'declared overflow', 'redirect loop']) {
  test(mode + ' preserves the destination and cleans up', { timeout: 5000 }, async t => {
    const { dir, file, options, warnings } = await fixture(t);
    await writeFile(file, 'original');
    let requests = 0;
    const base = await listen(t, http.createServer((req, res) => {
      ++requests;
      if (mode === 'no headers') return;
      if (mode === 'redirect loop') return res.writeHead(302, { location: '/' }).end();
      if (mode === 'chunked overflow') return res.write('abcdef');
      res.writeHead(200, { 'content-length': 10 });
      res.write('a');
      if (mode === 'truncated') res.end();
    }));
    const overflow = mode.endsWith('overflow');
    const attempts = overflow || mode === 'redirect loop' ? 1 : 5;
    const expected = overflow ? /exceeds/ : mode === 'redirect loop' ? /Too many redirects/ :
      mode === 'truncated' ? /Download failed: server closed connection/ : /timed out after 100ms/;
    const settings = { ...options, maxBytes: overflow ? 5 : 20, env: { PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT: '100' } };
    delete settings.timeout;
    if (attempts === 1) settings.attempts = attempts;
    await assert.rejects(download(base, file, settings), error => expected.test(error.cause.message));
    assert.equal(requests, mode === 'redirect loop' ? 11 : attempts);
    assert.equal(warnings.length, attempts);
    for (const warning of warnings) assert.match(warning, expected);
    assert.equal(await readFile(file, 'utf8'), 'original');
    assert.deepEqual(await readdir(dir), ['browser.zip']);
  });
}

test('trusted HTTPS forward proxy and HTTPS via CONNECT', { timeout: 5000 }, async t => {
  const { dir, file, options } = await fixture(t);
  const keyPath = join(dir, 'key.pem'), certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:archive.invalid',
    '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
  const ca = await readFile(certPath);
  const tls = { key: await readFile(keyPath), cert: ca };
  let path;
  const forward = await listen(t, https.createServer(tls, (req, res) => {
    path = req.url;
    res.end('forwarded');
  }));
  await download('http://archive.invalid/path', file, { ...options, ca, env: { ALL_PROXY: forward } });
  assert.equal(path, 'http://archive.invalid/path');
  assert.equal(await readFile(file, 'utf8'), 'forwarded');

  const origin = await listen(t, https.createServer(tls, (req, res) => res.end('tunneled')));
  const proxy = http.createServer();
  const sockets = new Set();
  let tunnels = 0;
  proxy.on('connect', (req, socket) => {
    assert.equal(req.url, 'archive.invalid:443');
    ++tunnels;
    socket.on('error', () => {});
    sockets.add(socket);
    const upstream = net.connect(Number(new URL(origin).port), '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.pipe(socket).pipe(upstream);
    });
    socket.on('close', () => upstream.destroy());
  });
  const address = await listen(t, proxy);
  try {
    await download('https://archive.invalid/archive', file, {
      ...options, ca, env: { HTTPS_PROXY: address, HTTP_PROXY: 'unused' },
    });
  } finally {
    for (const socket of sockets)
      socket.destroy();
  }
  assert.equal(tunnels, 1);
  assert.equal(await readFile(file, 'utf8'), 'tunneled');
});

test('retry starts with a fresh file and suppressed fixed-length progress', async t => {
  const { file, options, logs, warnings } = await fixture(t);
  let count = 0;
  const base = await listen(t, http.createServer((req, res) => {
    if (++count === 1)
      return res.writeHead(200, { 'content-length': 100 }).end('partial bytes');
    res.end('ok');
  }));
  const result = await download(base, file, { ...options, noProgress: true });
  assert.equal(result.attempt, 2);
  assert.equal(result.total, 2);
  assert.equal(await readFile(file, 'utf8'), 'ok');
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(logs.join('\n'), /% of|■/);
});

test('rejects unsupported routes before sending a request', async t => {
  const { file, options } = await fixture(t);
  await assert.rejects(download('file:///archive', file, options), /HTTP/);
  await assert.rejects(download('http://127.0.0.1/', file, {
    ...options, attempts: 1, proxy: 'http://proxy.invalid',
  }), error => /loopback test proxy/.test(error.cause.message));
});

test('the offline installer rejects a redirect outside its local mirror', async t => {
  const { file, options } = await fixture(t);
  const base = await listen(t, http.createServer((req, res) =>
    res.writeHead(302, { location: 'https://archive.invalid/build' }).end()));
  await assert.rejects(download(base, file, { ...options, loopbackOnly:true, attempts:1 }),
    error => /local browser mirror/.test(error.cause.message));
});

test('the browser endpoint restriction is reapplied before every redirect', async t => {
  const { file, options } = await fixture(t);
  let reached = false;
  const other = await listen(t, http.createServer((_req, res) => {
    reached = true;
    res.end('unexpected');
  }));
  const origin = await listen(t, http.createServer((_req, res) =>
    res.writeHead(307, {location:other + '/build'}).end()));
  await assert.rejects(download(origin, file, {
    ...options, attempts:1, allowEndpoint:url => url.origin === origin,
  }), error => /Unexpected browser download endpoint/.test(error.cause.message));
  assert.equal(reached, false);
});
