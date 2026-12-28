import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { APIRequestContext, APIResponse, request } from '../api.js';

async function startServer(t, handler, host = '127.0.0.1') {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  const addr = server.address();
  const formattedHost = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  const baseURL = `http://${formattedHost}:${addr.port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { server, baseURL, port: addr.port };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

test('all HTTP verbs, baseURL, params, headers, userAgent, and httpCredentials', async t => {
  const { baseURL } = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    res.statusCode = req.method === 'HEAD' ? 200 : 201;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('X-Custom', ['one', 'two']);
    res.setHeader('Set-Cookie', ['a=1; Path=/', 'b=2; Path=/']);
    if (req.method === 'HEAD') {
      res.setHeader('Content-Length', '42');
      res.end();
      return;
    }
    res.end(JSON.stringify({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: body.toString('utf8'),
    }));
  });

  const ctx = await request.newContext({
    baseURL: baseURL + '/api/v1/',
    extraHTTPHeaders: { 'X-Context': 'ctx-val', 'X-Override': 'from-ctx' },
    userAgent: 'TestAgent/1.0',
    httpCredentials: { username: 'alice', password: 'secret', send: 'always' },
  });
  t.after(() => ctx.dispose());
  assert.ok(ctx instanceof APIRequestContext);

  for (const [fn, expectedMethod] of [
    ['get', 'GET'],
    ['post', 'POST'],
    ['put', 'PUT'],
    ['patch', 'PATCH'],
    ['delete', 'DELETE'],
  ]) {
    const resp = await ctx[fn]('items?existing=1#frag', {
      params: { q: 'hello world', tag: ['x', 'y'] },
      headers: { 'X-Override': 'from-req', 'X-Skip': undefined },
    });
    assert.ok(resp instanceof APIResponse);
    assert.equal(resp.status(), 201);
    assert.equal(resp.statusText(), 'Created');
    assert.equal(resp.ok(), true);
    assert.equal(resp.url(), `${baseURL}/api/v1/items?existing=1&q=hello+world&tag=x&tag=y`);
    const hdrs = resp.headers();
    assert.equal(hdrs['x-custom'], 'one, two');
    assert.equal(hdrs['set-cookie'], 'a=1; Path=/\nb=2; Path=/');
    const arr = resp.headersArray();
    assert.equal(arr.filter(h => h.name.toLowerCase() === 'set-cookie').length, 2);

    const data = await resp.json();
    assert.equal(data.method, expectedMethod);
    assert.equal(data.url, '/api/v1/items?existing=1&q=hello+world&tag=x&tag=y');
    assert.equal(data.headers['x-context'], 'ctx-val');
    assert.equal(data.headers['x-override'], 'from-req');
    assert.equal(data.headers['x-skip'], undefined);
    assert.equal(data.headers['user-agent'], 'TestAgent/1.0');
    assert.equal(data.headers.authorization, 'Basic ' + Buffer.from('alice:secret').toString('base64'));
  }

  // Custom HTTP verb via fetch() + URLSearchParams params + HEAD empty body
  const custom = await ctx.fetch('/custom', {
    method: 'OPTIONS',
    params: new URLSearchParams([['p', '1'], ['p', '2']]),
  });
  const customJson = await custom.json();
  assert.equal(customJson.method, 'OPTIONS');
  assert.equal(customJson.url, '/custom?p=1&p=2');

  const head = await ctx.head('/head-check');
  assert.equal(head.status(), 200);
  assert.equal((await head.body()).length, 0);
  assert.equal(head.headers()['content-length'], '42');
});

test('JSON, text, binary, form, multipart, chunked, gzip, and 204 bodies', async t => {
  const binary = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x41, 0x00, 0x42]);
  const { baseURL } = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/echo-bin') {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(body.length));
      res.end(body);
      return;
    }
    if (req.url === '/chunked') {
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.write('hello ');
      await new Promise(r => setTimeout(r, 15));
      res.write('chunked ');
      await new Promise(r => setTimeout(r, 15));
      res.end('world');
      return;
    }
    if (req.url === '/gzip') {
      const zipped = gzipSync(binary);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(zipped.length));
      res.end(zipped);
      return;
    }
    if (req.url === '/empty') {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      contentType: req.headers['content-type'],
      bodyText: body.toString('utf8'),
      bodyBase64: body.toString('base64'),
    }));
  });

  const ctx = await request.newContext({ baseURL });
  t.after(() => ctx.dispose());

  // JSON
  const jsonResp = await (await ctx.post('/json', { data: { hello: 'world', n: 42 } })).json();
  assert.equal(jsonResp.contentType, 'application/json');
  assert.deepEqual(JSON.parse(jsonResp.bodyText), { hello: 'world', n: 42 });

  // String
  const strResp = await (await ctx.post('/text', { data: 'héllo\nworld' })).json();
  assert.equal(strResp.contentType, 'text/plain');
  assert.equal(strResp.bodyText, 'héllo\nworld');

  // Binary round-trip (Buffer and Uint8Array)
  const binResp = await ctx.post('/echo-bin', { data: binary });
  assert.deepEqual(await binResp.body(), binary);
  const u8Resp = await ctx.post('/echo-bin', { data: new Uint8Array(binary) });
  assert.deepEqual(await u8Resp.body(), binary);

  // Form
  const formResp = await (await ctx.post('/form', { form: { a: '1 2', b: true } })).json();
  assert.equal(formResp.contentType, 'application/x-www-form-urlencoded');
  assert.equal(formResp.bodyText, 'a=1+2&b=true');

  // Multipart with scalar field and binary file
  const mpResp = await (await ctx.post('/mp', {
    multipart: {
      title: 'doc',
      file: { name: 'bin.dat', mimeType: 'application/octet-stream', buffer: binary },
    },
  })).json();
  assert.match(mpResp.contentType, /^multipart\/form-data; boundary=/);
  assert.ok(mpResp.bodyText.includes('name="title"'));
  assert.ok(mpResp.bodyText.includes('doc'));
  assert.ok(mpResp.bodyText.includes('filename="bin.dat"'));
  assert.ok(Buffer.from(mpResp.bodyBase64, 'base64').includes(binary));

  // Chunked
  const chunked = await ctx.get('/chunked');
  assert.equal(await chunked.text(), 'hello chunked world');

  // Gzip
  const gzipped = await ctx.get('/gzip');
  assert.deepEqual(await gzipped.body(), binary);

  // 204 No Content
  const empty = await ctx.get('/empty');
  assert.equal(empty.status(), 204);
  assert.equal((await empty.body()).length, 0);
});

test('redirects handle 301/302/303/307/308, cookies, maxRedirects, and cross-origin header stripping', async t => {
  const target = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      method: req.method,
      url: req.url,
      body: body.toString('utf8'),
      auth: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
    }));
  });

  const origin = await startServer(t, async (req, res) => {
    const reqBody = await readBody(req);
    if (req.url === '/r301') {
      res.statusCode = 301;
      res.setHeader('Location', '/final');
      res.end();
      return;
    }
    if (req.url === '/r302') {
      res.statusCode = 302;
      res.setHeader('Location', '/final');
      res.setHeader('Set-Cookie', 'hop=yes; Path=/');
      res.end();
      return;
    }
    if (req.url === '/r307') {
      res.statusCode = 307;
      res.setHeader('Location', '/final');
      res.end();
      return;
    }
    if (req.url === '/r308') {
      res.statusCode = 308;
      res.setHeader('Location', '/final');
      res.end();
      return;
    }
    if (req.url === '/r303') {
      res.statusCode = 303;
      res.setHeader('Location', '/final');
      res.end();
      return;
    }
    if (req.url === '/cross') {
      res.statusCode = 302;
      res.setHeader('Location', `http://localhost:${target.port}/dest`);
      res.end();
      return;
    }
    if (req.url === '/loop') {
      res.statusCode = 302;
      res.setHeader('Location', '/loop');
      res.end();
      return;
    }
    if (req.url === '/final') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        method: req.method,
        url: req.url,
        body: reqBody.toString('utf8'),
        cookie: req.headers.cookie ?? null,
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  const ctx = await request.newContext({ baseURL: origin.baseURL });
  t.after(() => ctx.dispose());

  // 301 POST -> GET drops body
  const r301 = await ctx.post('/r301', { data: { drop: true } });
  const d301 = await r301.json();
  assert.equal(d301.method, 'GET');
  assert.equal(d301.body, '');

  // 302 POST -> GET drops body and captures Set-Cookie hop
  const r302 = await ctx.post('/r302', { data: { drop: true } });
  assert.equal(r302.url(), `${origin.baseURL}/final`);
  const d302 = await r302.json();
  assert.equal(d302.method, 'GET');
  assert.equal(d302.body, '');
  assert.equal(d302.cookie, 'hop=yes');

  // 307 and 308 preserve POST method and body
  const r307 = await ctx.post('/r307', { data: 'keep-me' });
  assert.equal(r307.url(), `${origin.baseURL}/final`);
  const d307 = await r307.json();
  assert.equal(d307.method, 'POST');
  assert.equal(d307.body, 'keep-me');

  const r308 = await ctx.post('/r308', { data: 'keep-308' });
  const d308 = await r308.json();
  assert.equal(d308.method, 'POST');
  assert.equal(d308.body, 'keep-308');

  // 303 PUT -> GET
  const r303 = await ctx.put('/r303', { data: 'drop-put' });
  assert.equal((await r303.json()).method, 'GET');

  // maxRedirects: 0 returns 302 directly
  const noRedir = await ctx.get('/r302', { maxRedirects: 0 });
  assert.equal(noRedir.status(), 302);
  assert.equal(noRedir.headers().location, '/final');

  // Cross-origin redirect strips explicit Authorization and Cookie (incl. jar scoped to 127.0.0.1)
  const cross = await ctx.get('/cross', {
    headers: { Authorization: 'Bearer secret', Cookie: 'explicit=1' },
  });
  assert.equal(cross.url(), `http://localhost:${target.port}/dest`);
  const crossJson = await cross.json();
  assert.equal(crossJson.auth, null);
  assert.equal(crossJson.cookie, null);

  // extraHTTPHeaders Authorization is also stripped on cross-origin redirect
  const authCtx = await request.newContext({
    baseURL: origin.baseURL,
    extraHTTPHeaders: { Authorization: 'Bearer from-context' },
  });
  t.after(() => authCtx.dispose());
  const crossAuth = await (await authCtx.get('/cross')).json();
  assert.equal(crossAuth.auth, null);

  // Redirect loop fails cleanly
  await assert.rejects(ctx.get('/loop', { maxRedirects: 3 }), /redirect/i);
});

test('cookies persist per context, stay isolated, and round-trip via storageState', async t => {
  const { baseURL } = await startServer(t, (req, res) => {
    if (req.url === '/login') {
      res.setHeader('Set-Cookie', ['sid=abc123; Path=/; HttpOnly', 'temp=1; Max-Age=0; Path=/']);
      res.end('logged in');
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ cookie: req.headers.cookie ?? '' }));
  });

  const ctx1 = await request.newContext({ baseURL });
  const ctx2 = await request.newContext({ baseURL });
  t.after(async () => {
    await ctx1.dispose();
    await ctx2.dispose();
  });

  await ctx1.get('/login');
  assert.equal((await (await ctx1.get('/whoami')).json()).cookie, 'sid=abc123');
  assert.equal((await (await ctx2.get('/whoami')).json()).cookie, '');

  const dir = mkdtempSync(join(tmpdir(), 'blood-api-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');

  const state = await ctx1.storageState({ path: statePath });
  assert.equal(state.cookies.length, 1);
  assert.equal(state.cookies[0].name, 'sid');
  assert.equal(state.cookies[0].value, 'abc123');
  assert.equal(state.cookies[0].httpOnly, true);
  assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')).cookies[0].name, 'sid');

  // Import from file path
  const ctx3 = await request.newContext({ baseURL, storageState: statePath });
  t.after(() => ctx3.dispose());
  assert.equal((await (await ctx3.get('/whoami')).json()).cookie, 'sid=abc123');

  // Import from object & integration hook _addCookies / _clearCookies
  const ctx4 = await request.newContext({ baseURL });
  t.after(() => ctx4.dispose());
  await ctx4._addCookies([{ name: 'shared', value: 'from-browser', domain: '127.0.0.1', path: '/' }]);
  assert.equal((await (await ctx4.get('/whoami')).json()).cookie, 'shared=from-browser');
  await ctx4._clearCookies();
  assert.equal((await (await ctx4.get('/whoami')).json()).cookie, '');
});

test('timeouts, failOnStatusCode, invalid inputs, connection refused, and disposal', async t => {
  const { baseURL, port } = await startServer(t, (req, res) => {
    if (req.url === '/slow') {
      const timer = setTimeout(() => res.end('late'), 2000);
      req.on('close', () => clearTimeout(timer));
      return;
    }
    if (req.url === '/notfound') {
      res.statusCode = 404;
      res.end('missing item');
      return;
    }
    if (req.url === '/badjson') {
      res.end('{not json');
      return;
    }
    res.end('ok');
  });

  const ctx = await request.newContext({ baseURL, timeout: 150 });
  const closedPort = port;

  // Timeout
  await assert.rejects(ctx.get('/slow'), /timed out/i);

  // failOnStatusCode (per-request & context)
  const r404 = await ctx.get('/notfound');
  assert.equal(r404.status(), 404);
  assert.equal(r404.ok(), false);
  await assert.rejects(ctx.get('/notfound', { failOnStatusCode: true }), /404/);

  const strictCtx = await request.newContext({ baseURL, failOnStatusCode: true });
  await assert.rejects(strictCtx.get('/notfound'), /404/);
  await strictCtx.dispose();

  // Invalid JSON in response.json()
  const badJson = await ctx.get('/badjson');
  await assert.rejects(badJson.json(), SyntaxError);

  // Response disposal
  await badJson.dispose();
  await assert.rejects(badJson.text(), /disposed/i);
  await assert.rejects(badJson.body(), /disposed/i);
  await assert.rejects(badJson.json(), /disposed/i);

  // Validation errors
  await assert.rejects(ctx.post('/x', { data: 'a', form: { b: '1' } }), /Only one of/);
  await assert.rejects(ctx.get('/x', { headers: { 'X-Bad': 'a\r\nb' } }), /Invalid header/);
  await assert.rejects(ctx.get('file:///etc/passwd'), /Unsupported protocol/i);

  // Context disposal
  await ctx.dispose();
  await ctx.dispose(); // idempotent
  await assert.rejects(ctx.get('/ok'), /disposed/i);

  // Connection refused against an unbound local port
  const tempServer = await startServer(t, (_req, res) => res.end('ok'));
  const deadPort = tempServer.port;
  await new Promise(resolve => tempServer.server.close(resolve));
  const deadCtx = await request.newContext({ timeout: 2000 });
  await assert.rejects(deadCtx.get(`http://127.0.0.1:${deadPort}/`), /Connect failed|refused|network/i);
  await deadCtx.dispose();
  assert.ok(closedPort > 0);
});

test('supports IPv6 loopback when available', async t => {
  let srv;
  try {
    srv = await startServer(t, (_req, res) => {
      res.setHeader('Content-Type', 'text/plain');
      res.end('ipv6-ok');
    }, '::1');
  } catch {
    t.skip('IPv6 loopback unavailable in this environment');
    return;
  }
  const ctx = await request.newContext({ baseURL: srv.baseURL });
  t.after(() => ctx.dispose());
  const resp = await ctx.get('/');
  assert.equal(resp.status(), 200);
  assert.equal(await resp.text(), 'ipv6-ok');
});

test('handles 256 KiB binary payload, HTTP/1.0 EOF-delimited body, RequestLike, and concurrent requests', async t => {
  const bigBinary = Buffer.alloc(256 * 1024);
  for (let i = 0; i < bigBinary.length; i++)
    bigBinary[i] = (i * 31 + 7) & 0xff;

  const { baseURL } = await startServer(t, async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/big') {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', String(body.length));
      res.end(body);
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ method: req.method, path: req.url }));
  });

  const rawSrv = createNetServer(socket => {
    socket.once('data', () => {
      socket.end('HTTP/1.0 200 OK\r\nContent-Type: text/plain\r\n\r\neof-body-ok');
    });
  });
  await new Promise(resolve => rawSrv.listen(0, '127.0.0.1', resolve));
  const rawPort = rawSrv.address().port;
  t.after(() => new Promise(resolve => rawSrv.close(resolve)));

  const ctx = await request.newContext({ baseURL });
  t.after(() => ctx.dispose());

  // Large binary round-trip
  const bigResp = await ctx.post('/big', { data: bigBinary });
  assert.deepEqual(await bigResp.body(), bigBinary);

  // HTTP/1.0 EOF-delimited body without Content-Length
  const eofResp = await ctx.get(`http://127.0.0.1:${rawPort}/eof`);
  assert.equal(eofResp.status(), 200);
  assert.equal(await eofResp.text(), 'eof-body-ok');

  // RequestLike object input
  const reqLike = { url: () => '/from-req-like', method: () => 'DELETE' };
  const fromReq = await (await ctx.fetch(reqLike)).json();
  assert.deepEqual(fromReq, { method: 'DELETE', path: '/from-req-like' });

  // Concurrent requests queued cleanly
  const results = await Promise.all([
    ctx.get('/one').then(r => r.json()),
    ctx.get('/two').then(r => r.json()),
    ctx.get('/three').then(r => r.json()),
  ]);
  assert.deepEqual(results.map(r => r.path), ['/one', '/two', '/three']);
});

test('HTTPS fallback enforces TLS verification, ignoreHTTPSErrors, binary body, and cookies', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-api-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath,
    '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });

  const server = createHttpsServer({
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  }, async (req, res) => {
    const body = await readBody(req);
    if (req.url === '/login') {
      res.setHeader('Set-Cookie', 'tls_sid=xyz; Path=/; Secure; HttpOnly');
      res.end('ok');
      return;
    }
    if (req.url === '/redir') {
      res.statusCode = 302;
      res.setHeader('Location', '/echo');
      res.end();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      method: req.method,
      cookie: req.headers.cookie ?? '',
      bodyBase64: body.toString('base64'),
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `https://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise(resolve => server.close(resolve)));

  // Self-signed cert is rejected by default
  const strictCtx = await request.newContext({ baseURL });
  t.after(() => strictCtx.dispose());
  await assert.rejects(strictCtx.get('/echo'), /certificate|ssl|https_error|curl/i);

  // ignoreHTTPSErrors: true succeeds, stores Secure cookie, handles redirect & binary POST
  const insecureCtx = await request.newContext({ baseURL, ignoreHTTPSErrors: true });
  t.after(() => insecureCtx.dispose());

  const login = await insecureCtx.get('/login');
  assert.equal(login.status(), 200);

  const payload = Buffer.from([0, 2, 128, 255, 65, 66]);
  const echoed = await (await insecureCtx.post('/echo', { data: payload })).json();
  assert.equal(echoed.method, 'POST');
  assert.equal(echoed.cookie, 'tls_sid=xyz');
  assert.deepEqual(Buffer.from(echoed.bodyBase64, 'base64'), payload);

  const redir = await insecureCtx.get('/redir');
  assert.equal(redir.url(), `${baseURL}/echo`);
  assert.equal((await redir.json()).cookie, 'tls_sid=xyz');
});

test('request traces record actions and isolate the network archive between recordings', async t => {
  const {ZipArchive} = await import('../har-zip.js');
  const dir = mkdtempSync(join(tmpdir(), 'blood-request-trace-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const {baseURL} = await startServer(t, (_, res) => res.end('response'));
  const api = await request.newContext();
  t.after(() => api.dispose());
  for (const snapshots of [true, false]) {
    const path = join(dir, snapshots + '.zip');
    await api.tracing.start({snapshots});
    await assert.rejects(api.tracing.start(), /already/);
    await api.post(baseURL + '/' + snapshots, {data:'payload'});
    await api.tracing.stop({path});
    const zip = new ZipArchive(readFileSync(path));
    const events = (await zip.read('trace.trace', 100000)).toString().trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.map(event => event.type), ['context-options','before','after']);
    assert.equal(events[1].params.method, 'POST');
    assert.equal(events[1].callId, events[2].callId);
    if (snapshots) {
      const entry = JSON.parse((await zip.read('trace.network', 100000)).toString()).snapshot;
      assert.equal(entry.request.url, baseURL + '/true');
      assert.equal((await zip.read(entry.request.postData._file, 100000)).toString(), 'payload');
    } else assert.equal(zip.names().includes('trace.network'), false);
  }
});
