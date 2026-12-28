import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from '../index.js';
import { ZipArchive } from '../har-zip.js';

const options = {skip: !process.env.CHROMIUM, timeout: 15000};

async function fixture(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  context.setDefaultTimeout(4000);
  return context;
}

test('background pages remain empty and ordinary pages never emit backgroundpage', options, async t => {
  const context = await fixture(t);
  const events = [];
  context.on('backgroundpage', page => events.push(page));
  const page = await context.newPage();
  assert.deepEqual(context.pages(), [page]);
  const pages = context.backgroundPages();
  assert.deepEqual(pages, []);
  pages.push(page);
  assert.deepEqual(context.backgroundPages(), []);
  await assert.rejects(context.waitForEvent('backgroundpage', {timeout: 50}), {name: 'TimeoutError'});
  await context.close();
  assert.deepEqual(events, []);
});

test('service worker identity, isolation and console delivery after the last page closes', options, async t => {
  const server = createServer((req, res) => {
    if (req.url === '/sw.js') res.writeHead(200, {'Content-Type': 'application/javascript'}).end('self.label = 42;');
    else res.writeHead(200, {'Content-Type': 'text/html'}).end('<title>Local</title>');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await fixture(t);
  const other = await context.browser().newContext();
  const seen = [];
  other.on('serviceworker', worker => seen.push(worker));
  assert.deepEqual(context.serviceWorkers(), []);
  const page = await context.newPage();
  await page.goto(origin);
  const [worker] = await Promise.all([
    context.waitForEvent('serviceworker', w => w.url() === origin + '/sw.js'),
    page.evaluate(async () => {
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
    }),
  ]);
  assert.equal(context.serviceWorkers().pop(), worker);
  assert.equal(context.serviceWorkers()[0], worker);
  assert.equal(await worker.evaluate(() => self.label), 42);
  assert.deepEqual(other.serviceWorkers(), []);
  assert.deepEqual(seen, []);
  await other.close();
  const message = worker.waitForEvent('console', m => m.text() === 'still running');
  await page.close();
  await worker.evaluate(() => { setTimeout(() => console.log('still running'), 200); });
  const log = await message;
  assert.equal(log.worker(), worker);
  assert.equal(log.page(), null);
  const order = [];
  worker.once('close', w => order.push(w));
  context.once('close', c => order.push(c));
  await context.close();
  assert.deepEqual(order, [worker, context]);
  assert.deepEqual(context.serviceWorkers(), []);
  await assert.rejects(worker.evaluate('1'), /closed/);
});

test('context tracing exports a named group and its page action', options, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'context-trace-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'trace.zip');
  const context = await fixture(t);
  const page = await context.newPage();
  await context.tracing.start({snapshots: true});
  const group = await context.tracing.group('local action');
  await page.setContent('<button>Trace me</button>');
  await page.locator('button').click();
  await group.dispose();
  await context.tracing.stop({path});
  const archive = await ZipArchive.open(path);
  const events = (await archive.read('trace.trace', 4 << 20)).toString().trim().split('\n').map(JSON.parse);
  const parent = events.find(e => e.type === 'before' && e.title === 'local action');
  assert.ok(parent);
  assert.ok(events.some(e => e.method === 'click' && e.parentId === parent.callId));
  await context.close();
  await assert.rejects(context.tracing.start(), /closed/);
});
