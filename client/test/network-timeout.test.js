import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { request } from '../api.js';

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

async function context(t) {
  const api = await request.newContext();
  t.after(() => api.dispose());
  return api;
}

test('a stalled response fails at the requested timeout', { timeout: 30000 }, async t => {
  const port = await listen(t, () => {});
  const api = await context(t);
  const start = Date.now();
  await assert.rejects(api.get(`http://127.0.0.1:${port}/`, { timeout: 1500 }), /Timeout 1500ms exceeded/);
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 1000 && elapsed < 4500, `took ${elapsed}ms`);
});

test('the timeout already applies while connecting', { timeout: 30000 }, async t => {
  const api = await context(t);
  const start = Date.now();
  // TEST-NET-3 is unroutable. Some networks refuse it instead of dropping it.
  const error = await api.get('http://203.0.113.1/', { timeout: 1500 }).then(() => undefined, e => e);
  assert.ok(error);
  if (!/Timeout 1500ms exceeded/.test(error.message)) return t.skip('TEST-NET does not stall here: ' + error.message);
  assert.ok(Date.now() - start < 4500);
});

test('a black-holed first address does not use the whole timeout', { timeout: 30000 }, async t => {
  const port = await listen(t, (req, res) => res.end('ok'));
  const api = await context(t);
  const response = await api.get(`http://dual-stack.test:${port}/`, {
    timeout: 10000, __testHookLookup: async () => [{ address: '203.0.113.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
  });
  assert.equal(await response.text(), 'ok');
});

test('client certificate options are validated like Playwright', async () => {
  for (const [certificate, message] of [
    [{}, /origin is required/],
    [{ origin: 'https://a' }, /None of cert, key, passphrase or pfx is specified/],
    [{ origin: 'https://a', certPath: 'c' }, /cert is specified without key/],
    [{ origin: 'https://a', key: Buffer.from('k') }, /key is specified without cert/],
    [{ origin: 'https://a', certPath: 'c', keyPath: 'k', pfxPath: 'p', passphrase: 'x' }, /pfx is specified together with/],
  ])
    await assert.rejects(request.newContext({ clientCertificates: [certificate] }), message);
});
