import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { brotliCompressSync, deflateRawSync, deflateSync } from 'node:zlib';
import { request } from '../api.js';

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: server.address().port, url: 'http://127.0.0.1:' + server.address().port };
}

async function context(t, options) {
  const api = await request.newContext(options);
  t.after(() => api.dispose());
  return api;
}

const basic = pair => 'Basic ' + Buffer.from(pair).toString('base64');

test('requests run in parallel and keep each other\'s cookies', { timeout: 10_000 }, async t => {
  const waiting = [];
  const { url } = await serve(t, (req, res) => {
    res.setHeader('set-cookie', `${req.url.slice(1)}=1; Path=/`);
    waiting.push(res);
    // Nobody gets an answer before all three requests have arrived.
    if (waiting.length === 3) for (const each of waiting) each.end();
  });
  const api = await context(t, { baseURL: url });
  await Promise.all(['a', 'b', 'c'].map(name => api.get('/' + name)));
  assert.deepEqual((await api.cookies()).map(c => c.name).sort(), ['a', 'b', 'c']);
});

test('dispose aborts requests in flight and leaves other contexts alone', { timeout: 10_000 }, async t => {
  const closed = [];
  let arrived;
  const both = new Promise(resolve => { arrived = resolve; });
  const { url } = await serve(t, (req, res) => {
    if (req.url === '/ok') return res.end('ok');
    // Windows can report ECONNRESET before close on an aborted connection.
    closed.push(new Promise((resolve, reject) => {
      req.socket.once('error', error => { if (error.code !== 'ECONNRESET') reject(error); });
      req.socket.once('close', resolve);
    }));
    if (closed.length === 2) arrived();
  });
  const api = await request.newContext({ baseURL: url, timeout: 0 });
  const other = await context(t, { baseURL: url });
  const pending = [api.get('/hang'), api.post('/hang')].map(p => assert.rejects(p, /Request context disposed\./));
  await both;
  await api.dispose();
  await Promise.all([...pending, ...closed]);
  await assert.rejects(api.get('/ok'), /has been closed/);
  assert.equal(await (await other.get('/ok')).text(), 'ok');
});

test('a context that is never disposed does not keep Node running', async t => {
  const { url } = await serve(t, (req, res) => res.end('ok'));
  const script = `import { request } from ${JSON.stringify(new URL('../api.js', import.meta.url).href)};
    const api = await request.newContext(); console.log(await (await api.get(process.argv[1])).text());`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, url], { timeout: 5_000 });
  assert.equal(stdout, 'ok\n');
});

test('credentials answer challenges and stay with their origin', async t => {
  const seen = [];
  const handler = (req, res) => {
    seen.push(req.headers.authorization);
    if (req.url === '/away') return res.writeHead(302, { location: other.url + '/open' }).end();
    if (req.url !== '/open' && !req.headers.authorization) res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' });
    res.end();
  };
  const other = await serve(t, handler);
  const { url } = await serve(t, handler);
  const user = { username: 'user', password: 'pass' };

  const lazy = await context(t, { httpCredentials: { ...user, send: 'unauthorized' } });
  assert.equal((await lazy.get(url)).status(), 200);
  assert.deepEqual(seen.splice(0), [undefined, basic('user:pass')]);

  const scoped = await context(t, { httpCredentials: [{ ...user, origin: url, send: 'always' }] });
  assert.equal((await scoped.get(other.url)).status(), 401);
  assert.equal((await scoped.get(url + '/away')).status(), 200);
  assert.deepEqual(seen.splice(0), [undefined, basic('user:pass'), undefined]);

  // Without origin and send, a redirect must not carry the header elsewhere.
  const plain = await context(t, { httpCredentials: user });
  await plain.get(url + '/away');
  assert.deepEqual(seen.splice(0), [undefined, undefined]);
  assert.equal((await plain.get(url)).status(), 200);
  assert.deepEqual(seen.splice(0), [undefined, basic('user:pass')]);
  await assert.rejects(context(t, { httpCredentials: { ...user, send: 'maybe' } }), /send must be/);
});

test('deflate and Brotli bodies, truncated bodies and stray bytes', async t => {
  const bodies = { deflate: deflateSync('zlib'), raw: deflateRawSync('raw'), br: brotliCompressSync('brotli') };
  let attempts = 0;
  const { url } = await serve(t, (req, res) => {
    const name = req.url.slice(1);
    if (name === 'cut') {
      if (attempts++) return res.end('whole');
      res.writeHead(200, { 'content-length': 100 }).write('part');
      return setTimeout(() => req.socket.destroy(), 20);
    }
    if (name === 'stray') return res.socket.end('HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\nab');
    if (name === 'bad') return res.writeHead(200, { 'content-encoding': 'br' }).end('Hello');
    res.writeHead(200, { 'content-encoding': name === 'raw' ? 'deflate' : name }).end(bodies[name]);
  });
  const api = await context(t, { baseURL: url });
  assert.equal(await (await api.get('/deflate')).text(), 'zlib');
  assert.equal(await (await api.get('/raw')).text(), 'raw');
  assert.equal(await (await api.get('/br')).text(), 'brotli');
  await assert.rejects(api.get('/bad'), /failed to decompress 'br' encoding/);
  await assert.rejects(api.get('/stray'), /Parse Error: Expected HTTP/);
  await assert.rejects(api.get('/cut'), error => error.code === 'ECONNRESET' && /aborted/.test(error.message));
  attempts = 0;
  assert.equal(await (await api.get('/cut', { maxRetries: 1 })).text(), 'whole');
});

test('Brotli bodies are decoded once for the response and HAR', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bw-br-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'response.har');
  const body = 'Hello 🌍'.repeat(100);
  const { url } = await serve(t, (req, res) => {
    if (req.url === '/redirect')
      return res.writeHead(302, { location: '/', 'content-encoding': 'br' }).end('ignored');
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'br' });
    res.end(brotliCompressSync(body));
  });
  const api = await context(t);
  await api.tracing.startHar(path);
  assert.equal(await (await api.get(url + '/redirect')).text(), body);
  await api.tracing.stopHar();
  const [, entry] = JSON.parse(await readFile(path, 'utf8')).log.entries;
  assert.equal(entry.response.content.text, body);
  assert.equal(entry.response.content.size, Buffer.byteLength(body));
});

test('HAR retains the HTTP response when Brotli decoding fails', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bw-invalid-br-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'response.har');
  const { url } = await serve(t, (req, res) => {
    res.writeHead(200, { 'content-encoding': 'br', 'x-request-id': 'test-42' });
    res.end('Hello');
  });
  const api = await context(t);
  await api.tracing.startHar(path);
  await assert.rejects(api.get(url), /failed to decompress 'br' encoding/);
  await api.tracing.stopHar();
  const [{ response }] = JSON.parse(await readFile(path, 'utf8')).log.entries;
  assert.equal(response.status, 200);
  assert.equal(response.statusText, 'OK');
  assert.ok(response.headers.some(h => h.name.toLowerCase() === 'x-request-id' && h.value === 'test-42'));
  assert.match(response._failureText, /failed to decompress 'br' encoding/);
  assert.equal(response.content.text, undefined);
});

test('a lookup hook replaces DNS on every hop and its errors reach the caller', async t => {
  const { url, port } = await serve(t, (req, res) => {
    if (req.url === '/') return res.writeHead(302, { location: `http://second.invalid:${port}/end` }).end();
    res.end(req.headers.host);
  });
  const api = await context(t);
  const asked = [];
  const __testHookLookup = host => { asked.push(host); return [{ address: '127.0.0.1', family: 4 }]; };
  const response = await api.get(`http://first.invalid:${port}/`, { __testHookLookup });
  assert.equal(await response.text(), `second.invalid:${port}`);
  assert.deepEqual(asked, ['first.invalid', 'second.invalid']);
  await assert.rejects(api.get(`http://first.invalid:${port}/`, { __testHookLookup() { throw Error('no such host'); } }), /no such host/);
  assert.equal((await api.get(url + '/end')).status(), 200);
});

test('secure cookies stay off plain HTTP except on loopback', async t => {
  const { port } = await serve(t, (req, res) => res.end(req.headers.cookie ?? ''));
  const api = await context(t);
  const __testHookLookup = () => [{ address: '127.0.0.1', family: 4 }];
  for (const domain of ['localhost', 'site.invalid'])
    await api.addCookies([{ name: 's', value: domain, domain, path: '/', secure: true }]);
  const get = async host => (await api.get(`http://${host}:${port}/`, { __testHookLookup })).text();
  assert.equal(await get('localhost'), 's=localhost');
  assert.equal(await get('site.invalid'), '');
});

test('timing covers the final hop and plain HTTP has no security details', async t => {
  const { url } = await serve(t, (req, res) => setTimeout(() => res.end('ok'), 30));
  const api = await context(t);
  const response = await api.get(url);
  const timing = response.timing();
  assert.ok(Math.abs(timing.startTime - Date.now()) < 5_000);
  assert.ok(timing.responseStart - timing.requestStart >= 25, JSON.stringify(timing));
  assert.ok(timing.responseEnd >= timing.responseStart);
  assert.equal(timing.secureConnectionStart, -1);
  assert.equal(await response.securityDetails(), null);
});
