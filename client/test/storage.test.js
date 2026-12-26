import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test('storageState and setStorageState handle file paths, validation and opt-in IndexedDB', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-storage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.json');
  const { context, calls } = mockContext();

  await assert.rejects(context.storageState({ indexedDB: 'yes' }), /indexedDB/);
  await context.storageState({ indexedDB: true });
  assert.equal(JSON.parse(calls.at(-1)[1]).indexedDB, true);
  await assert.rejects(context.setStorageState([]), /object or file path/);
  await assert.rejects(context.setStorageState({ origins: new Array(1) }), /origin string/);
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

test('cookie URL normalization is shared by addition, lookup and storage import', async () => {
  const { context, calls } = mockContext();
  const url = 'http://user:password@LOCALHOST:80/old/%2e%2e/café/file?q=a#b';
  const cookie = Object.freeze({ name: 'marker', value: '', url });
  const normalized = 'http://localhost/caf%C3%A9/file';
  await context.addCookies([cookie]);
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), [{ ...cookie, url: normalized }]);
  await context.cookies([url]);
  assert.deepEqual(JSON.parse(calls.at(-1)[1]), [normalized]);
  await context.setStorageState({ cookies: [cookie] });
  assert.deepEqual(JSON.parse(calls.at(-1)[1]).cookies, [{ ...cookie, url: normalized }]);

  for (const expires of [-2, NaN, Infinity, 253402300800])
    await assert.rejects(context.addCookies([cookie, { ...cookie, expires }]), /valid expires/);
  await assert.rejects(context.addCookies(new Array(1)), /Cookie must be an object/);
  await assert.rejects(context.cookies([url, null]), /string/);
  await assert.rejects(context.addCookies([cookie, { ...cookie, url: 'http://[bad' }]), /Invalid URL/);
  await assert.rejects(context.setStorageState({ cookies: [{ ...cookie, secure: 'false' }] }), /boolean/);
  assert.equal(calls.length, 3);
});

test('clearCookies snapshots filters and leaves caller regex state untouched', async () => {
  const { context } = mockContext();
  const base = { value: 'v', domain: 'localhost', path: '/' };
  await context.addCookies([{ ...base, name: 'first' }, { ...base, name: 'second' }]);
  const name = /^first$/g;
  name.lastIndex = 2;
  const filter = { name, path: '/' };
  const clearing = context.clearCookies(filter);
  filter.path = '/different';
  await clearing;
  assert.deepEqual((await context.cookies()).map(c => c.name), ['second']);
  assert.equal(name.lastIndex, 2);
});

test('Chromium clears matching partitioned and ordinary cookies while preserving other names', {
  skip: !process.env.CHROMIUM,
  timeout: 30000,
}, async t => {
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const cookie = { name: 'remove', value: 'plain', domain: '127.0.0.1', path: '/', secure: true, sameSite: 'None' };
  const partitionKey = 'https://127.0.0.1';
  await context.addCookies([
    cookie,
    { ...cookie, value: 'partitioned', partitionKey },
    { ...cookie, name: 'keep', partitionKey },
  ]);
  const before = await context.cookies();
  assert.equal(before.length, 3);
  const keep = before.find(c => c.name === 'keep');
  assert.equal(keep.partitionKey, partitionKey);
  await context.clearCookies({ name: 'remove' });
  assert.deepEqual(await context.cookies(), [keep]);
});

for (const engine of ['chromium', 'firefox', 'webkit']) {
  test(`${engine} isolates loopback cookies and round-trips browser and HTTP cookies`, {
    skip: !process.env[engine.toUpperCase()],
    timeout: 30000,
  }, async t => {
    const headers = new Map();
    const server = createServer((req, res) => {
      headers.set(req.url, req.headers.cookie ?? '');
      if (req.url === '/seed')
        res.setHeader('Set-Cookie', ['hidden=server; HttpOnly; Path=/; SameSite=Strict', 'empty=; Path=/']);
      res.setHeader('Content-Type', 'text/html');
      res.end('<!doctype html><title>Cookies</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}`;
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const first = await browser.newContext();
    const other = await browser.newContext();
    const expires = Math.floor(Date.now() / 1000) + 3600;
    await first.addCookies([{ name: 'user', value: 'first', url, expires }]);
    await other.addCookies([{ name: 'user', value: 'other', url, expires: -1 }]);
    const page = await first.newPage();
    const secondPage = await other.newPage();
    await page.goto(url + '/seed');
    await secondPage.goto(url + '/other');
    assert.equal(headers.get('/seed'), 'user=first');
    assert.equal(headers.get('/other'), 'user=other');
    await page.evaluate(() => { document.cookie = 'local=John Doe; SameSite=Lax'; });
    const cookies = await first.cookies();
    assert.deepEqual(cookies.map(c => c.name).sort(), ['empty', 'hidden', 'local', 'user']);
    assert.equal(cookies.find(c => c.name === 'user').expires, expires);
    assert.equal(cookies.find(c => c.name === 'empty').value, '');
    assert.equal(cookies.find(c => c.name === 'local').expires, -1);
    const hidden = cookies.find(c => c.name === 'hidden');
    assert.equal(hidden.httpOnly, true);
    assert.equal(hidden.sameSite, 'Strict');
    assert.equal(await secondPage.evaluate(() => document.cookie), 'user=other');
    await first.clearCookies();
    assert.deepEqual(await first.cookies(), []);
    assert.equal(await page.evaluate(() => document.cookie), '');
    await first.addCookies(cookies);
    assert.deepEqual(new Set(await first.cookies()), new Set(cookies));
    assert.deepEqual(await page.evaluate(() => document.cookie.split('; ').sort()),
      ['empty=', 'local=John Doe', 'user=first']);
    assert.deepEqual((await other.cookies()).map(c => [c.value, c.expires]), [['other', -1]]);
  });

  test(`${engine} canonicalizes cookie paths, filters precisely and excludes expired state`, {
    skip: !process.env[engine.toUpperCase()],
    timeout: 30000,
  }, async t => {
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const domain = '127.0.0.1';
    const url = 'http://' + domain;
    const root = { name: 'same', value: 'root', domain, path: '/' };
    await context.addCookies([{ name: 'limit', value: 'v', url: 'https://' + domain,
      sameSite: 'None', expires: 253402300799 }]);
    const [secure] = await context.cookies(url);
    assert.equal(secure.secure, true);
    assert.equal(secure.sameSite, 'None');
    assert.ok(secure.expires > Date.now() / 1000 && secure.expires <= 253402300799);
    await context.clearCookies({ domain });
    assert.deepEqual(await context.cookies(), []);
    await context.addCookies([
      root,
      { name: 'same', value: 'nested', url: url + '/old/../api/file' },
      { ...root, name: 'temp1', value: 'one' },
      { ...root, name: 'temp2', value: 'two' },
      { ...root, name: 'expired', expires: 1 },
    ]);
    const values = async urls => (await context.cookies(urls)).map(c => c.value).sort();
    assert.deepEqual(await values([url + '/api', url + '/api/file']), ['nested', 'one', 'root', 'two']);
    assert.deepEqual(await values(url + '/api/../apiv2'), ['one', 'root', 'two']);
    await context.clearCookies({ name: 'same', domain, path: '/api' });
    assert.deepEqual(await values(), ['one', 'root', 'two']);
    await context.clearCookies({ name: /^temp/g, path: '/', domain: /^127\./ });
    assert.deepEqual(await values(), ['root']);
    await context.addCookies([{ ...root, name: '', value: 'nameless' }]);
    await context.clearCookies({ name: '' });
    assert.deepEqual(await values(), ['root']);
    const state = await context.storageState();
    await context.addCookies([{ ...root, expires: 0 }]);
    assert.deepEqual(await values(), []);
    await context.setStorageState(state);
    assert.deepEqual(await context.cookies(), state.cookies);

    // Do not issue a navigation that could flush stale cookies before enumeration.
    const expires = Math.floor(Date.now() / 1000) + 2;
    await context.addCookies([{ ...root, name: 'brief', value: 'live', expires }]);
    assert.deepEqual(await values(), ['live', 'root']);
    await new Promise(resolve => setTimeout(resolve, expires * 1000 - Date.now() + 50));
    assert.deepEqual(await values(), ['root']);
    assert.deepEqual((await context.storageState()).cookies, state.cookies);
  });
}

test('virtual credentials are isolated copies and exported only by request', async () => {
  const { context } = mockContext();
  const credential = await context.credentials.create('test.invalid');
  const snapshot = await context.storageState({ credentials: true });
  assert.deepEqual(snapshot.credentials, [credential]);
  const options = {};
  const ordinary = context.storageState(options);
  options.credentials = true;
  assert.equal('credentials' in await ordinary, false);
  credential.signCount++;
  const { context: other } = mockContext();
  assert.deepEqual(await other.credentials.get(), []);
  await other.setStorageState(snapshot);
  assert.deepEqual(await other.credentials.get(), snapshot.credentials);
  await other.setStorageState({});
  assert.deepEqual(await other.credentials.get(), []);
  assert.deepEqual(await context.credentials.get(), snapshot.credentials);
});

for (const engine of ['chromium', 'firefox', 'webkit']) {
  test(`${engine} restores object and file snapshots once, before the first page script`, {
    skip: !process.env[engine.toUpperCase()], timeout: 30000,
  }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-storage-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'nested', 'state.json');
    const visits = [];
    const server = createServer((req, res) => {
      visits.push(req.url);
      res.setHeader('content-type', 'text/html');
      res.end('<script>window.initial = [localStorage.getItem("value"),document.cookie]</script>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const value = 'quote " </script> \\n 🐝';
    const state = {
      cookies: [{ name: 'seed', value: 'yes', url: origin }],
      origins: [{ origin, localStorage: [{ name: 'value', value }] }],
    };
    const options = { storageState: state, permissions: ['geolocation'], geolocation: { latitude: 0, longitude: 7 } };
    const context = await browser.newContext(options);
    assert.deepEqual(context.pages(), []);
    const saved = await context.storageState({ path });
    assert.deepEqual(saved.origins, state.origins);
    assert.deepEqual(visits, []);
    const first = await context.newPage();
    await first.goto(origin + '/start');
    assert.deepEqual(await first.evaluate(() => window.initial), [value, 'seed=yes']);
    await first.localStorage.setItem('value', 'changed');
    await first.sessionStorage.setItem('value', 'tab');
    const second = await context.newPage();
    await second.goto(origin + '/second');
    assert.equal(await second.localStorage.getItem('value'), 'changed');
    assert.equal(await second.sessionStorage.getItem('value'), null);
    assert.equal(await second.evaluate(() => navigator.permissions.query({ name: 'geolocation' }).then(s => s.state)), 'granted');
    await context.setGeolocation(null);
    await context.clearPermissions();
    await context.close();
    const page = await browser.newPage({ storageState: path });
    await page.goto(origin + '/restored');
    assert.deepEqual(await page.evaluate(() => window.initial), [value, 'seed=yes']);
    await page.close();
    assert.deepEqual(browser.contexts(), []);
    assert.ok(!visits.includes('/'));
    writeFileSync(path, 'not-json');
    await assert.rejects(browser.newPage({ storageState: path }), /Error reading storage state from/);
    await assert.rejects(browser.newContext({ storageState: state, permissions: ['bogus'] }), /Unknown permission/);
    await assert.rejects(browser.newContext({ geolocation: { latitude: 0 } }), /longitude: expected float/);
    assert.deepEqual(browser.contexts(), []);
    const isolated = await browser.newPage();
    await isolated.goto(origin + '/fresh');
    assert.deepEqual(await isolated.evaluate(() => window.initial), [null, '']);
  });
}
