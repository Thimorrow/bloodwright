import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { request } from '../api.js';

function openssl(args, cwd) {
  return execFileSync('openssl', args, { cwd, stdio: 'pipe' });
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

let dir;
let ccServer;
let ccUrl;
let ccOrigin;
let redirectServer;
let redirectUrl;
let redirectOrigin;
let plainServer;
let plainUrl;
let plainOrigin;
let trustedCertPath;
let trustedKeyPath;
let trustedEncKeyPath;
let trustedPfxPath;
let legacyPfxPath;
let hasLegacyPfx = false;
let selfSignedCertPath;
let selfSignedKeyPath;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'blood-cc-test-'));

  // Server CA / cert with SANs for localhost and 127.0.0.1.
  const serverKey = join(dir, 'server-key.pem');
  const serverCert = join(dir, 'server-cert.pem');
  openssl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', serverKey, '-out', serverCert,
    '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], dir);

  // Trusted client cert signed by server CA.
  trustedKeyPath = join(dir, 'alice-key.pem');
  trustedCertPath = join(dir, 'alice-cert.pem');
  const aliceCsr = join(dir, 'alice.csr');
  openssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', trustedKeyPath, '-out', aliceCsr, '-subj', '/CN=Alice'], dir);
  openssl([
    'x509', '-req', '-in', aliceCsr, '-CA', serverCert, '-CAkey', serverKey,
    '-set_serial', '01', '-days', '2', '-out', trustedCertPath,
  ], dir);

  // Encrypted PEM key for passphrase testing.
  trustedEncKeyPath = join(dir, 'alice-key-enc.pem');
  openssl(['pkey', '-in', trustedKeyPath, '-aes256', '-passout', 'pass:pem-secret', '-out', trustedEncKeyPath], dir);

  // Modern PFX (PKCS#12 with AES-256-CBC / SHA-256).
  trustedPfxPath = join(dir, 'alice.pfx');
  openssl([
    'pkcs12', '-export', '-out', trustedPfxPath,
    '-inkey', trustedKeyPath, '-in', trustedCertPath,
    '-passout', 'pass:secure',
  ], dir);

  // Legacy PFX (RC2-40-CBC) if supported by the installed openssl CLI.
  legacyPfxPath = join(dir, 'alice-legacy.pfx');
  try {
    openssl([
      'pkcs12', '-export', '-legacy', '-out', legacyPfxPath,
      '-inkey', trustedKeyPath, '-in', trustedCertPath,
      '-passout', 'pass:secure',
    ], dir);
    hasLegacyPfx = true;
  } catch {
    // OpenSSL without legacy provider loaded cannot generate a legacy PFX;
    // still check using Playwright's fixture only when not present? Skip cleanly.
    const fixture = join(dir, 'unused-legacy.pfx');
    writeFileSync(fixture, Buffer.alloc(0));
  }

  // Self-signed untrusted client cert.
  selfSignedKeyPath = join(dir, 'bob-key.pem');
  selfSignedCertPath = join(dir, 'bob-cert.pem');
  openssl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', selfSignedKeyPath, '-out', selfSignedCertPath,
    '-days', '2', '-subj', '/CN=Bob',
  ], dir);

  const serverOpts = {
    key: readFileSync(serverKey),
    cert: readFileSync(serverCert),
    ca: [readFileSync(serverCert)],
    requestCert: true,
    rejectUnauthorized: false,
  };

  ccServer = https.createServer(serverOpts, (req, res) => {
    const cert = req.socket.getPeerCertificate();
    if (req.socket.authorized) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`Hello ${cert.subject.CN}, issued by ${cert.issuer.CN}`);
    } else if (cert.subject) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Sorry ${cert.subject.CN}, issued by ${cert.issuer.CN}`);
    } else {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Client certificate required');
    }
  });
  const ccPort = await listen(ccServer);
  ccOrigin = `https://127.0.0.1:${ccPort}`;
  ccUrl = `${ccOrigin}/`;

  redirectServer = https.createServer({
    key: readFileSync(serverKey),
    cert: readFileSync(serverCert),
  }, (_req, res) => {
    res.writeHead(302, { Location: ccUrl });
    res.end();
  });
  const redirectPort = await listen(redirectServer);
  redirectOrigin = `https://localhost:${redirectPort}`;
  redirectUrl = `${redirectOrigin}/redir`;

  plainServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('plain ok');
  });
  const plainPort = await listen(plainServer);
  plainOrigin = `http://127.0.0.1:${plainPort}`;
  plainUrl = `${plainOrigin}/hello`;
});

after(async () => {
  await Promise.all([
    ccServer && close(ccServer),
    redirectServer && close(redirectServer),
    plainServer && close(plainServer),
  ]);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('validates clientCertificates input rules', async () => {
  await assert.rejects(() => request.newContext({ clientCertificates: [{}] }), /clientCertificates\.origin is required/);
  await assert.rejects(() => request.newContext({ clientCertificates: [{ origin: 'test' }] }), /None of cert, key, passphrase or pfx is specified/);
  await assert.rejects(() => request.newContext({ clientCertificates: [{ origin: 'test', certPath: trustedCertPath }] }), /cert is specified without key/);
  await assert.rejects(() => request.newContext({ clientCertificates: [{ origin: 'test', keyPath: trustedKeyPath }] }), /key is specified without cert/);
  await assert.rejects(() => request.newContext({
    clientCertificates: [{
      origin: 'test',
      certPath: trustedCertPath,
      keyPath: trustedKeyPath,
      pfxPath: trustedPfxPath,
      passphrase: 'secure',
    }],
  }), /pfx is specified together with cert, key or passphrase/);
});

test('sends no client certificate when none is configured', async () => {
  const ctx = await request.newContext({ ignoreHTTPSErrors: true });
  try {
    const res = await ctx.get(ccUrl);
    assert.equal(res.status(), 401);
    assert.match(await res.text(), /Client certificate required/);
  } finally {
    await ctx.dispose();
  }
});

test('keeps supporting plain http with clientCertificates configured', async () => {
  const ctx = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: plainOrigin, certPath: trustedCertPath, keyPath: trustedKeyPath }],
  });
  try {
    const res = await ctx.get(plainUrl);
    assert.equal(res.status(), 200);
    assert.equal(await res.text(), 'plain ok');
  } finally {
    await ctx.dispose();
  }
});

test('sends trusted and untrusted PEM certificates (paths, buffers, trailing slash)', async () => {
  const trusted = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccUrl, certPath: trustedCertPath, keyPath: trustedKeyPath }],
  });
  const trustedBuf = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{
      origin: ccOrigin,
      cert: readFileSync(trustedCertPath),
      key: readFileSync(trustedKeyPath),
    }],
  });
  const untrusted = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccOrigin, certPath: selfSignedCertPath, keyPath: selfSignedKeyPath }],
  });
  try {
    const r1 = await trusted.get(ccUrl);
    assert.equal(r1.status(), 200);
    assert.match(await r1.text(), /Hello Alice, issued by localhost/);

    const r2 = await trustedBuf.get(ccUrl);
    assert.equal(r2.status(), 200);
    assert.match(await r2.text(), /Hello Alice, issued by localhost/);

    const r3 = await untrusted.get(ccUrl);
    assert.equal(r3.status(), 403);
    assert.match(await r3.text(), /Sorry Bob, issued by Bob/);
  } finally {
    await Promise.all([trusted.dispose(), trustedBuf.dispose(), untrusted.dispose()]);
  }
});

test('supports encrypted PEM key with passphrase', async () => {
  const ctx = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{
      origin: ccOrigin,
      certPath: trustedCertPath,
      keyPath: trustedEncKeyPath,
      passphrase: 'pem-secret',
    }],
  });
  try {
    const res = await ctx.get(ccUrl);
    assert.equal(res.status(), 200);
    assert.match(await res.text(), /Hello Alice/);
  } finally {
    await ctx.dispose();
  }
});

test('does not leak client certificate across cross-origin redirect', async () => {
  const ctx = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: redirectOrigin, certPath: trustedCertPath, keyPath: trustedKeyPath }],
  });
  try {
    const res = await ctx.get(redirectUrl);
    assert.equal(res.url(), ccUrl);
    assert.equal(res.status(), 401);
    assert.match(await res.text(), /Client certificate required/);
  } finally {
    await ctx.dispose();
  }
});

test('supports PFX certificates (path and buffer) and rejects bad passphrase', async () => {
  const okPath = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccOrigin, pfxPath: trustedPfxPath, passphrase: 'secure' }],
  });
  const okBuf = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccOrigin, pfx: readFileSync(trustedPfxPath), passphrase: 'secure' }],
  });
  const badPass = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccOrigin, pfxPath: trustedPfxPath, passphrase: 'this-password-is-incorrect' }],
  });
  try {
    const r1 = await okPath.get(ccUrl);
    assert.equal(r1.status(), 200);
    assert.match(await r1.text(), /Hello Alice/);

    const r2 = await okBuf.get(ccUrl);
    assert.equal(r2.status(), 200);
    assert.match(await r2.text(), /Hello Alice/);

    await assert.rejects(() => badPass.get(ccUrl), /mac verify failure/);
  } finally {
    await Promise.all([okPath.dispose(), okBuf.dispose(), badPass.dispose()]);
  }
});

test('rejects legacy PFX only on matching origin', { skip: !hasLegacyPfx && 'openssl cannot export legacy PFX' }, async () => {
  const ctx = await request.newContext({
    ignoreHTTPSErrors: true,
    clientCertificates: [{ origin: ccOrigin, pfxPath: legacyPfxPath, passphrase: 'secure' }],
  });
  try {
    // Non-matching HTTP request must still succeed.
    const ok = await ctx.get(plainUrl);
    assert.equal(ok.status(), 200);
    await assert.rejects(() => ctx.get(ccUrl), /Unsupported TLS certificate/);
  } finally {
    await ctx.dispose();
  }
});

test('browser API requests keep client certificates scoped to the owning context', {skip:!process.env.CHROMIUM}, async () => {
  const {chromium} = await import('../index.js');
  const browser = await chromium.launch();
  try {
    await assert.rejects(browser.newContext({clientCertificates:[{}]}), /origin is required/);
    const authenticated = await browser.newContext({
      ignoreHTTPSErrors:true,
      clientCertificates:[{origin:ccOrigin, certPath:trustedCertPath, keyPath:trustedKeyPath}],
    });
    const isolated = await browser.newContext({ignoreHTTPSErrors:true});
    const page = await authenticated.newPage();
    assert.equal((await page.request.get(ccUrl)).status(), 200);
    assert.equal((await isolated.request.get(ccUrl)).status(), 401);
  } finally { await browser.close(); }
});
