import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

async function servePage(t) {
  const server = createServer((_, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><title>CacheStorage fixture</title>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

for (const engine of ['chromium', 'firefox', 'webkit']) {
  const options = { skip: !process.env[engine.toUpperCase()], timeout: 30000 };

  test(`${engine} preserves bytes and HTTP metadata in native CacheStorage`, options, async t => {
    const origin = await servePage(t);
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);

    // Include all byte values, exercise the serializer across chunks, and
    // leave bytes outside the view to detect accidental widening to its buffer.
    const backing = Buffer.alloc(65540);
    for (let i = 0; i < backing.length; i++)
      backing[i] = i % 256;
    const body = backing.subarray(1, -2);
    const name = 'bytes " \\ 🐝';
    const path = '/resource?label=%22%5C%0A';
    await page.evaluate(async ({ name, path, body }) => {
      const cache = await caches.open(name);
      const request = new Request(path, { headers: { 'x-language': 'en' } });
      await cache.put(request, new Response(body, {
        status: 201,
        statusText: 'Created',
        headers: { 'content-type': 'application/octet-stream', vary: 'x-language' },
      }));
    }, { name, path, body });

    const entry = await page.evaluate(async ({ name, path }) => {
      const cache = await caches.open(name);
      const [key] = await cache.keys();
      const response = await caches.match(key, { cacheName: name });
      return {
        url: key.url,
        method: key.method,
        requestHeaders: [...key.headers],
        status: response.status,
        statusText: response.statusText,
        responseHeaders: [...response.headers],
        body: await response.arrayBuffer(),
        mismatchedVary: await cache.match(path) === undefined,
        ignoredVary: !!(await cache.match(path, { ignoreVary: true })),
      };
    }, { name, path });
    const { body: stored, ...metadata } = entry;
    assert.ok(stored instanceof ArrayBuffer);
    assert.deepEqual(Buffer.from(stored), body);
    assert.deepEqual(metadata, {
      url: origin + path,
      method: 'GET',
      requestHeaders: [['x-language', 'en']],
      status: 201,
      statusText: 'Created',
      responseHeaders: [['content-type', 'application/octet-stream'], ['vary', 'x-language']],
      mismatchedVary: true,
      ignoredVary: true,
    });

    assert.deepEqual(await page.evaluate(async name => {
      return [await caches.has(name), await caches.delete(name), await caches.has(name)];
    }, name), [true, true, false]);
  });

  test(`${engine} scopes native CacheStorage to the current origin and context`, options, async t => {
    const origin = await servePage(t);
    const otherOrigin = await servePage(t);
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(origin);
    await page.localStorage.setItem('saved', 'local');
    await page.sessionStorage.setItem('saved', 'session');
    await page.evaluate(async () => {
      const cache = await caches.open('shared');
      await cache.put('/entry', new Response('same-origin entry'));
    });

    const peer = await context.newPage();
    await peer.goto(origin);
    const read = () => caches.match('/entry').then(response => response?.text());
    assert.equal(await peer.evaluate(read), 'same-origin entry');
    assert.equal(await peer.sessionStorage.getItem('saved'), null);
    assert.equal(await peer.localStorage.getItem('saved'), 'local');

    await peer.goto(otherOrigin);
    assert.deepEqual(await peer.evaluate(() => caches.keys()), []);
    assert.equal(await page.evaluate(read), 'same-origin entry');

    const state = await context.storageState();
    assert.deepEqual(state, { cookies: [], origins: [{ origin, localStorage: [{ name: 'saved', value: 'local' }] }] });
    const isolated = await browser.newPage({ storageState: state });
    await isolated.goto(origin);
    assert.deepEqual(await isolated.evaluate(() => caches.keys()), []);
    assert.equal(await isolated.localStorage.getItem('saved'), 'local');
    assert.equal(await isolated.sessionStorage.getItem('saved'), null);

    await context.close();
    await assert.rejects(page.evaluate(read), {message:'Target page, context or browser has been closed'});
    assert.deepEqual(await isolated.evaluate(() => caches.keys()), []);
  });
}
