import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { request } from '../api.js';
import * as engines from '../index.js';
import { TimeoutError } from '../errors.js';

async function listen(t, server) {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return server.address().port;
}

async function newContext(t, options) {
  const context = await request.newContext({ timeout: 2000, ...options });
  t.after(() => context.dispose());
  return context;
}

test('reports final response metadata and preserves repeated headers', async t => {
  const targetPort = await listen(t, createServer((_req, res) => {
    res.writeHead(201, 'Final response', [
      'X-Repeated', 'one',
      'x-repeated', 'two',
      'X-Repeated', 'two',
      'Set-Cookie', 'a=one; Path=/',
      'set-cookie', 'b=two; Path=/',
      'Constructor', 'value',
    ]);
    res.end('done');
  }));
  const originPort = await listen(t, createServer((_req, res) => {
    res.writeHead(302, { Location: `http://localhost:${targetPort}/target` });
    res.end();
  }));
  const context = await newContext(t, { baseURL: `http://127.0.0.1:${originPort}` });
  const response = await context.get('/redirect');

  assert.equal(response.url(), `http://localhost:${targetPort}/target`);
  assert.equal(response.status(), 201);
  assert.equal(response.statusText(), 'Final response');
  assert.equal(response.ok(), true);
  assert.deepEqual(await response.serverAddr(), { ipAddress: '127.0.0.1', port: targetPort });
  const headers = response.headers();
  assert.equal(headers['x-repeated'], 'one, two, two');
  assert.equal(headers['set-cookie'], 'a=one; Path=/\nb=two; Path=/');
  assert.equal(headers.constructor, 'value');
  assert.deepEqual(response.headersArray().filter(({ name }) => name.toLowerCase() === 'x-repeated'), [
    { name: 'X-Repeated', value: 'one' },
    { name: 'x-repeated', value: 'two' },
    { name: 'X-Repeated', value: 'two' },
  ]);
  assert.match(inspect(response), /^APIResponse: 201 Final response\n/);
  assert.match(inspect(response), /  X-Repeated: one/);
});

test('an invalid BLOOD_API_CURL never falls back to PATH', async t => {
  const previous = process.env.BLOOD_API_CURL;
  const dir = await mkdtemp(join(tmpdir(), 'blood missing curl '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  try {
    for (const [path, message] of [
      ['curl', /BLOOD_API_CURL must be an absolute executable path/],
      [join(dir, 'missing.exe'), /Failed to spawn curl/],
    ]) {
      process.env.BLOOD_API_CURL = path;
      const context = await request.newContext({ timeout: 2000 });
      try {
        await assert.rejects(context.get('https://127.0.0.1:1/'), message);
      } finally {
        await context.dispose();
      }
    }
  } finally {
    if (previous === undefined) delete process.env.BLOOD_API_CURL;
    else process.env.BLOOD_API_CURL = previous;
  }
});

test('reports HTTPS peer metadata without changing the binary body', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blood-api-response-tls-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });
  const key = await readFile(keyPath);
  const cert = await readFile(certPath);
  const payload = Buffer.concat([Buffer.from([0, 0xff, 0x80]), Buffer.from('\n127.0.0.9 65535\n')]);
  const port = await listen(t, createHttpsServer({ key, cert }, (_req, res) => res.end(payload)));
  const context = await newContext(t, {
    baseURL: `https://127.0.0.1:${port}`,
    ignoreHTTPSErrors: true,
  });
  const response = await context.get('/');
  const details = await response.securityDetails();
  assert.equal(details.subjectName, '127.0.0.1');
  assert.equal(details.issuer, '127.0.0.1');
  assert.match(details.protocol, /^TLSv1\.[23]$/);
  assert.ok(details.validTo > details.validFrom);
  const address = await response.serverAddr();
  assert.deepEqual(address, { ipAddress: '127.0.0.1', port });
  address.port = 0;
  assert.deepEqual(await response.serverAddr(), { ipAddress: '127.0.0.1', port });
  assert.deepEqual(await response.body(), payload);
  assert.deepEqual(await (await context.head('/')).body(), Buffer.alloc(0));
});

test('failOnStatusCode includes the decoded and bounded response text', async t => {
  const long = '🌻'.repeat(1100);
  const exact = '€'.repeat(1000);
  const malformed = Buffer.from([0x61, 0xff, 0xe2, 0x82]);
  const port = await listen(t, createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/long' });
      res.end('redirect');
      return;
    }
    res.writeHead(422, 'Invalid input', { 'Set-Cookie': 'seen=yes; Path=/' });
    const chunks = { '/long': long, '/exact': exact, '/malformed': malformed };
    res.end(chunks[req.url]);
  }));
  const context = await newContext(t, { baseURL: `http://127.0.0.1:${port}`, failOnStatusCode: true });
  for (const [path, expected] of [
    ['/long', long.slice(0, 997) + '...'],
    ['/exact', exact],
    ['/malformed', malformed.toString('utf8')],
    ['/empty', ''],
  ]) {
    await assert.rejects(context.get(path), {
      code: 'http_status',
      message: 'fetch: 422 Invalid input' + (expected ? `\nResponse text:\n${expected}` : ''),
    });
  }
  await assert.rejects(context.head('/long'), { code: 'http_status', message: 'fetch: 422 Invalid input' });
  await assert.rejects(context.get('/redirect'), /422 Invalid input\nResponse text:/);
  const redirect = await context.get('/redirect', { maxRedirects: 0 });
  assert.equal(redirect.status(), 302);
  assert.equal(redirect.ok(), false);
  assert.equal(await redirect.text(), 'redirect');
  const response = await context.get('/long', { failOnStatusCode: false });
  assert.equal(response.ok(), false);
  assert.equal(await response.text(), long);
  assert.equal((await context.storageState()).cookies[0].name, 'seen');
});

test('reports native timeouts with the effective Playwright timeout', async t => {
  const port = await listen(t, createServer(() => {}));
  const context = await newContext(t, { baseURL: `http://127.0.0.1:${port}`, timeout: 75 });
  for (const [timeout, milliseconds] of [[undefined, 75], [25, 25]]) {
    await assert.rejects(context.get('/', { timeout }), error =>
      error instanceof TimeoutError &&
      error.code === 'timeout' &&
      error.message.includes(`Timeout ${milliseconds}ms exceeded`));
  }
});

test('disposing a request context releases only its own response bodies', async t => {
  const port = await listen(t, createServer((_req, res) => res.end('{"ok":true}')));
  const baseURL = `http://127.0.0.1:${port}`;
  const context = await newContext(t, { baseURL });
  const sibling = await newContext(t, { baseURL });
  const [single, response, siblingResponse] = await Promise.all([
    context.get('/single'), context.get('/body'), sibling.get('/sibling'),
  ]);
  assert.deepEqual(await response.json(), { ok: true });
  await single[Symbol.asyncDispose]();
  await single.dispose();
  await assert.rejects(single.body(), /Response has been disposed/);
  assert.deepEqual(await response.json(), { ok: true });

  const disposal = context.dispose({ reason: 'job completed' });
  await Promise.all([disposal, context.dispose({ reason: 'second attempt' })]);
  for (const read of ['body', 'text', 'json'])
    await assert.rejects(response[read](), /Response has been disposed/);
  await response.dispose();
  await assert.rejects(context.get('/new'), { message: 'job completed' });
  await assert.rejects(context.storageState(), { message: 'job completed' });

  assert.equal(response.status(), 200);
  assert.equal(response.url(), baseURL + '/body');
  assert.ok(response.headers().date);
  assert.deepEqual(await response.serverAddr(), { ipAddress: '127.0.0.1', port });
  assert.deepEqual(await siblingResponse.json(), { ok: true });
  assert.deepEqual(await (await sibling.get('/new')).json(), { ok: true });
});

test('disposal prevents publishing a response from an in-flight fetch', async t => {
  const opened = Promise.withResolvers();
  const port = await listen(t, createServer((_req, res) => opened.resolve(res)));
  const context = await newContext(t, { baseURL: `http://127.0.0.1:${port}` });
  const fetch = assert.rejects(context.get('/pending'), { message: 'stopping' });
  const res = await opened.promise;
  const disposal = context.dispose({ reason: 'stopping' });
  res.end('completed during disposal');
  await Promise.all([fetch, disposal]);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' browser request responses expire with their context even without close listeners', {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const port = await listen(t, createServer((_req, res) => {
      res.setHeader('Set-Cookie', 'shared=yes; Path=/');
      res.end('browser body');
    }));
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({baseURL: `http://127.0.0.1:${port}`});
    const api = context.request;
    assert.equal(context.listenerCount('close'), 0);
    const response = await api.get('/');
    assert.equal(await response.text(), 'browser body');
    assert.equal((await context.cookies())[0].value, 'yes');
    await context.removeAllListeners();
    await context.close();
    await assert.rejects(response.text(), /Response has been disposed/);
    await assert.rejects(api.get('/'), /Target page, context or browser has been closed/);
    assert.equal(response.status(), 200);
  });
}
