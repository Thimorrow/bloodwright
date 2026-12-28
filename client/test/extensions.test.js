import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from '../index.js';
import { checkLaunchArgs } from '../attachment.js';

function extension(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood extension-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({
    manifest_version:3, name:'Local test', version:'1.0', background:{service_worker:'worker.js'},
  }));
  writeFileSync(join(dir, 'worker.js'), `
    globalThis.zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    globalThis.instance = crypto.randomUUID();
  `);
  return dir;
}

const switches = paths => ['--load-extension=' + paths, '--disable-extensions-except=' + paths];

test('extension switches are paired, persistent-only and keep sandbox checks', t => {
  const a = extension(t), b = extension(t);
  const args = switches(a + ',' + b);
  assert.deepEqual(checkLaunchArgs('chromium', args, true), args);
  assert.throws(() => checkLaunchArgs('chromium', args), /Unsupported browser argument/);
  for (const bad of [[args[0]], [args[0], switches(a)[1]], [...args, args[0]], switches('relative'),
    switches(a + ','), switches(join(a, 'missing')), [...args, '--remote-debugging-address=0.0.0.0']])
    assert.throws(() => checkLaunchArgs('chromium', bad, true), /extension|Unsupported browser argument/);
});

test('extension launch rejects Headless Shell before starting a browser', async t => {
  await assert.rejects(chromium.launchPersistentContext('', {
    args:switches(extension(t)), executablePath:'/tmp/chrome-headless-shell',
  }), /Extensions require full Chromium/);
});

test('full Chromium loads a local MV3 worker with context settings', {
  skip:!process.env.CHROMIUM || process.env.CHROMIUM.includes('headless-shell'), timeout:30000,
}, async t => {
  const context = await chromium.launchPersistentContext('', {
    args:switches(extension(t)), timezoneId:'Asia/Tokyo', userAgent:'LocalTest/1.0',
  });
  try {
    const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', {timeout:5000});
    assert.match(sw.url(), /^chrome-extension:\/\/[a-p]{32}\/worker\.js$/);
    assert.equal(await sw.evaluate(() => globalThis.zone), 'Asia/Tokyo');
    // Chromium applies the service worker override to outgoing requests.
    const server = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end(req.headers['user-agent']);
    }).listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    assert.equal(await sw.evaluate(async url => (await fetch(url)).text(), url), 'LocalTest/1.0');
    assert.deepEqual(context.backgroundPages(), []);
  } finally { await context.close(); }
});

test('worker restart keeps the public object and replaces its execution context', {
  skip:!process.env.CHROMIUM || process.env.CHROMIUM.includes('headless-shell'), timeout:30000,
}, async t => {
  const context = await chromium.launchPersistentContext('', {args:switches(extension(t))});
  try {
    const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', {timeout:5000});
    const before = await sw.evaluate(() => globalThis.instance);
    const session = await context.newCDPSession(context.pages()[0]);
    const scopeURL = new URL('.', sw.url()).href;
    const version = status => new Promise(resolve => {
      const updated = ({versions}) => {
        const match = versions.find(v => v.scriptURL === sw.url() && v.runningStatus === status);
        if (!match) return;
        session.off('ServiceWorker.workerVersionUpdated', updated);
        resolve(match.versionId);
      };
      session.on('ServiceWorker.workerVersionUpdated', updated);
    });
    const running = version('running');
    await session.send('ServiceWorker.enable');
    const versionId = await running;
    const stopped = version('stopped');
    await session.send('ServiceWorker.stopWorker', {versionId});
    await stopped;
    const restarted = version('running');
    await session.send('ServiceWorker.startWorker', {scopeURL});
    await restarted;
    const after = await sw.evaluate(() => globalThis.instance);
    assert.ok(before && after && before !== after);
    assert.equal(context.serviceWorkers()[0], sw);
  } finally { await context.close(); }
});
