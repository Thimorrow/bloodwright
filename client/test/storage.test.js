import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installStorage } from '../storage.js';
import * as engines from '../index.js';

function mockContext() {
  const calls = [];
  let closed = false;
  let store = [];
  let failNext = null;
  const context = {
    isClosed: () => closed,
    _close() { closed = true; },
  };
  installStorage(context, async (method, value) => {
    calls.push([method, value]);
    if (failNext) {
      const err = failNext;
      failNext = null;
      throw err;
    }
    if (method === 'storage.cookies')
      return JSON.stringify(store);
    if (method === 'storage.addCookies') {
      const incoming = JSON.parse(value);
      for (const c of incoming) {
        if (c.expires === 0) {
          store = store.filter(e => !(e.name === c.name && e.domain === c.domain && e.path === c.path));
        } else {
          store.push({
            domain: c.domain || 'example.com',
            path: c.path || '/',
            expires: c.expires ?? -1,
            httpOnly: !!c.httpOnly,
            secure: !!c.secure,
            sameSite: c.sameSite || 'Lax',
            ...c,
          });
        }
      }
      return '';
    }
    if (method === 'storage.clearCookies') {
      const filter = JSON.parse(value || '{}');
      store = store.filter(c => {
        if (filter.name !== undefined && c.name !== filter.name) return true;
        if (filter.domain !== undefined && c.domain !== filter.domain) return true;
        if (filter.path !== undefined && c.path !== filter.path) return true;
        return false;
      });
      return '';
    }
    if (method === 'storage.exportState') {
      return JSON.stringify({
        cookies: store,
        origins: [{ origin: 'http://127.0.0.1:1234', localStorage: [{ name: 'k', value: 'v' }] }],
      });
    }
    return '';
  });
  return { context, calls, setFailNext: err => { failNext = err; } };
}

test('installStorage attaches context methods and handles cookies + RegExp clearCookies', async () => {
  const { context, calls } = mockContext();
  assert.deepEqual(await context.cookies(), []);
  await context.cookies('https://example.com/a');
  assert.deepEqual(calls.at(-1), ['storage.cookies', '["https://example.com/a"]']);

  await context.addCookies([
    { name: 'sess_1', value: 'a', domain: 'example.com', path: '/' },
    { name: 'sess_2', value: 'b', domain: 'other.com', path: '/api' },
    { name: 'keep', value: 'c', domain: 'example.com', path: '/' },
  ]);
  assert.equal((await context.cookies()).length, 3);

  // String filters use direct storage.clearCookies command.
  await context.clearCookies({ name: 'keep', domain: 'example.com', path: '/' });
  assert.deepEqual(calls.at(-1), ['storage.clearCookies', '{"name":"keep","domain":"example.com","path":"/"}']);
  assert.equal((await context.cookies()).length, 2);

  // RegExp filter with /g flag resets lastIndex and expires matches keeping original values.
  const regex = /^sess_/g;
  await context.clearCookies({ name: regex, domain: /example\.com$/ });
  const remaining = await context.cookies();
  assert.deepEqual(remaining.map(c => c.name), ['sess_2']);
  const expireCall = calls.find(([m, v]) => m === 'storage.addCookies' && v.includes('"expires":0'));
  assert.ok(expireCall);
  assert.equal(JSON.parse(expireCall[1])[0].value, 'a');

  await context.clearCookies();
  assert.deepEqual(calls.at(-1), ['storage.clearCookies', '{}']);
  assert.deepEqual(await context.cookies(), []);
});

test('grantPermissions is additive per origin and rolls back on driver error', async () => {
  const { context, calls, setFailNext } = mockContext();
  await context.grantPermissions(['geolocation'], { origin: 'https://example.com/page' });
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), {
    permissions: ['geolocation'],
    origin: 'https://example.com',
  });
  await context.grantPermissions(['notifications'], { origin: 'https://example.com' });
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), {
    permissions: ['geolocation', 'notifications'],
    origin: 'https://example.com',
  });

  setFailNext(new Error('Unknown permission: nope'));
  await assert.rejects(
    context.grantPermissions(['nope'], { origin: 'https://example.com' }),
    /Unknown permission/,
  );
  // Failed permission must NOT poison the tracked set.
  await context.grantPermissions(['camera'], { origin: 'https://example.com' });
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), {
    permissions: ['geolocation', 'notifications', 'camera'],
    origin: 'https://example.com',
  });

  await context.clearPermissions();
  assert.deepEqual(calls.at(-1), ['storage.clearPermissions', '']);
  await context.grantPermissions(['geolocation'], { origin: 'https://example.com' });
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), {
    permissions: ['geolocation'],
    origin: 'https://example.com',
  });
});

test('setGeolocation validates bounds and supports clearing with null', async () => {
  const { context, calls } = mockContext();
  await context.setGeolocation({ latitude: 48.137, longitude: 11.576 });
  const payload = JSON.parse(calls.at(-1)[1]);
  assert.equal(payload.latitude, 48.137);
  assert.equal(payload.longitude, 11.576);
  assert.equal(payload.accuracy, 0);
  assert.equal(typeof payload.timestamp, 'number');

  await context.setGeolocation(null);
  assert.equal(calls.at(-1)[1], 'null');

  await assert.rejects(context.setGeolocation({ latitude: 95, longitude: 0 }), /latitude/);
  await assert.rejects(context.setGeolocation({ latitude: 0, longitude: 181 }), /longitude/);
  await assert.rejects(context.setGeolocation({ latitude: 0, longitude: 0, accuracy: -1 }), /accuracy/);
});

test('storageState and setStorageState handle file paths, validation and indexedDB rejection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const { context, calls } = mockContext();

  await assert.rejects(context.storageState({ indexedDB: true }), /indexedDB/);
  const saved = await context.storageState({ path });
  assert.deepEqual(saved, JSON.parse(readFileSync(path, 'utf8')));
  assert.equal(saved.origins[0].origin, 'http://127.0.0.1:1234');

  await context.setStorageState(path);
  const imported = JSON.parse(calls.at(-1)[1]);
  assert.equal(imported.clear, true);
  assert.deepEqual(imported.clearOrigins, ['http://127.0.0.1:1234']);
  assert.equal(imported.origins[0].localStorage[0].name, 'k');

  await assert.rejects(
    context.setStorageState({ origins: [{ origin: 'file:///tmp/x', localStorage: [] }] }),
    /protocol/,
  );
  await assert.rejects(
    context.addCookies([{ name: 'a', value: 'b', url: 'about:blank' }]),
    /Blank page/,
  );
  await assert.rejects(
    context.addCookies([{ name: 'a', value: 'b', url: 'https://example.com', domain: 'example.com' }]),
    /either url or domain/,
  );

  context._close();
  await assert.rejects(context.cookies(), /closed/);
  await assert.rejects(context.clearCookies(), /closed/);
  await assert.rejects(context.storageState(), /closed/);
  await assert.rejects(context.grantPermissions(['geolocation']), /closed/);
  await assert.rejects(context.setGeolocation(null), /closed/);
});

test('Chromium client integration: cookies, storageState, permissions and geolocation', {
  skip: !process.env.CHROMIUM || typeof engines.chromium.launch !== 'function',
  timeout: 30000,
}, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Storage</title><p>ready</p>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());

  const probe = await browser.newContext();
  if (typeof probe.cookies !== 'function') {
    t.skip('client/index.js does not yet wire installStorage');
    await probe.close();
    return;
  }

  const c1 = probe;
  const c2 = await browser.newContext();
  await c1.addCookies([
    { name: 'alpha', value: '1', url: `${origin}/a/b` },
    { name: 'beta', value: '2', domain: '127.0.0.1', path: '/', httpOnly: true },
  ]);
  assert.equal((await c1.cookies(`${origin}/a/c`)).map(c => c.name).sort().join(','), 'alpha,beta');
  assert.deepEqual((await c1.cookies(`${origin}/other`)).map(c => c.name), ['beta']);
  assert.deepEqual(await c2.cookies(), []);

  await c1.clearCookies({ name: /^al/ });
  assert.deepEqual((await c1.cookies()).map(c => c.name), ['beta']);

  const p1 = await c1.newPage();
  await p1.goto(`${origin}/`);
  await p1.evaluate(() => localStorage.setItem('user', 'ella'));
  const state = await c1.storageState();
  assert.equal(state.cookies[0].name, 'beta');
  assert.equal(state.origins[0].origin, origin);
  assert.deepEqual(state.origins[0].localStorage, [{ name: 'user', value: 'ella' }]);

  await c2.setStorageState(state);
  const p2 = await c2.newPage();
  await p2.goto(`${origin}/`);
  assert.equal(await p2.evaluate(() => localStorage.getItem('user')), 'ella');
  assert.equal((await c2.cookies())[0].value, '2');

  await c1.grantPermissions(['geolocation'], { origin });
  await c1.setGeolocation({ latitude: 37.7749, longitude: -122.4194, accuracy: 5 });
  assert.equal(await p1.evaluate(() => navigator.permissions.query({ name: 'geolocation' }).then(s => s.state)), 'granted');
  const coords = await p1.evaluate(() => new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }),
      err => reject(new Error(err.message)),
    );
  }));
  assert.equal(coords.lat, 37.7749);
  assert.equal(coords.lng, -122.4194);
  assert.equal(coords.acc, 5);

  await c1.clearPermissions();
  assert.notEqual(await p1.evaluate(() => navigator.permissions.query({ name: 'geolocation' }).then(s => s.state)), 'granted');
});
