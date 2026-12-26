import assert from 'node:assert/strict';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { referenceProxy } from '../../tools/reference-egress.mjs';

function through(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = request({hostname:'127.0.0.1', port, agent:false, method, path});
    req.once('response', res => { res.resume(); resolve(res.statusCode); });
    req.once('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.once('error', reject);
    req.end();
  });
}

test('the reference proxy denies HTTP and CONNECT only for the selected upstream files', {timeout:5000}, async () => {
  const name = 'page-event-request.spec.ts';
  assert.equal(await referenceProxy(resolve(name)), undefined);
  assert.equal(await referenceProxy(resolve('.reference/playwright/tests/page/page-goto.spec.ts')), undefined);
  const proxy = await referenceProxy(resolve('.reference/playwright/tests/page', name));
  try {
    assert.equal(await through(proxy.port, 'GET', 'http://example.invalid/'), 403);
    assert.equal(await through(proxy.port, 'CONNECT', 'example.invalid:443'), 403);
    let closed = false;
    const fake = {newPage: async () => ({goto: async () => ({status:() => 403}), close:async () => { closed = true; }})};
    await assert.rejects(proxy.verify(fake), /HTTP proxy check failed/);
    assert.equal(closed, true);
  } finally { await proxy.close(); }
  await assert.rejects(through(proxy.port, 'GET', '/'), {code:'ECONNREFUSED'});
});
