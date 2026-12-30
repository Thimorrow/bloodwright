import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ZipArchive } from '../har-zip.js';
import { chromium } from '../index.js';
import { hooks } from '../instrumentation.js';
import { CallbackClock } from '../test-clock.js';

const options = {skip:!process.env.CHROMIUM, timeout:20000};
let browser, server, origin, other;

before(async () => {
  if (options.skip) return;
  server = createServer((request, response) => response.writeHead(200, {'content-type':'text/html',
    ...(request.url === '/csp' && {'content-security-policy':"script-src 'none'"})}).end('<title>local</title>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  other = 'http://localhost:' + server.address().port;
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); server?.close(); });

const stored = page => page.evaluate(async () => ({
  cookie:document.cookie, local:localStorage.length, session:sessionStorage.length,
  databases:(await indexedDB.databases()).length, caches:(await caches.keys()).length,
}));

test('a reused context keeps its identity but none of the previous test', options, async () => {
  const first = await browser._newWorkerContextForReuse({userAgent:'one'});
  const page = await first.newPage();
  await first.addInitScript(() => { window.injected = true; });
  await first.exposeFunction('binding', () => 1);
  await first.route('**/routed', route => route.fulfill({body:'routed'}));
  await first.grantPermissions(['geolocation'], {origin});
  for (const url of [origin, other]) {
    await page.goto(url);
    await page.evaluate(async () => {
      document.cookie = 'a=b';
      localStorage.a = sessionStorage.a = 'b';
      await caches.open('c');
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('db');
        request.onsuccess = () => { request.result.close(); resolve(); };
        request.onerror = reject;
      });
    });
  }
  // This page would keep writing if it survived.
  await page.evaluate(() => { setInterval(() => { localStorage.late = '1'; }, 0); });
  let closed = 0;
  first.on('close', () => closed++);
  await browser._releaseReusedContext('Test ended.');
  assert.equal(closed, 1);
  assert.ok(first.isClosed() && page.isClosed());
  await assert.rejects(page.title(), /Test ended|closed/);

  const second = await browser._newWorkerContextForReuse({userAgent:'two'});
  assert.notEqual(second, first);
  assert.equal(second._guid, first._guid);
  assert.equal(second.pages().length, 1);
  const [next] = second.pages();
  for (const url of [origin, other]) {
    await next.goto(url);
    assert.deepEqual(await stored(next), {cookie:'', local:0, session:0, databases:0, caches:0});
  }
  await next.goto(origin + '/routed');
  assert.deepEqual(await next.evaluate(async () => [document.title, typeof window.injected, typeof window.binding, navigator.userAgent,
    (await navigator.permissions.query({name:'geolocation'})).state]), ['local', 'undefined', 'undefined', 'two', 'prompt']);
  await browser._releaseReusedContext('Test ended.');

  // An option which cannot change afterwards needs another context.
  const third = await browser._newWorkerContextForReuse({userAgent:'two', timezoneId:'Europe/Berlin'});
  assert.notEqual(third._guid, first._guid);
  // Neither can a context return which the test has closed itself.
  await third.close();
  const fourth = await browser._newWorkerContextForReuse({userAgent:'two', timezoneId:'Europe/Berlin'});
  assert.notEqual(fourth._guid, third._guid);
  await fourth.close();
  assert.equal(browser.contexts().length, 0);
});

test('bypassCSP lets injected scripts run', options, async () => {
  for (const bypassCSP of [false, true]) {
    const context = await browser.newContext({bypassCSP});
    const page = await context.newPage();
    await page.goto(origin + '/csp');
    await page.addScriptTag({content:'window.ran = true'}).catch(() => {});
    assert.equal(await page.evaluate(() => !!window.ran), bypassCSP);
    await context.close();
  }
  await assert.rejects(browser.newContext({bypassCSP:'yes'}), /bypassCSP must be a boolean/);
});

test('ordinary trace action parameters mask input text by default', options, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-private-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const privateBrowser = await chromium.launch({env:{BLOOD_TRACE_INPUTS:undefined}});
  t.after(() => privateBrowser.close());
  const context = await privateBrowser.newContext();
  const page = await context.newPage();
  await page.setContent('<input>');
  const path = join(dir, 'trace.zip');
  await context.tracing.start();
  await page.fill('input', 'synthetic-private-value');
  await context.tracing.stop({path});
  const archive = await ZipArchive.open(path);
  const text = (await archive.read('trace.trace', 1 << 24)).toString();
  assert.ok(text.includes('[redacted]'));
  assert.ok(!text.includes('synthetic-private-value'));
});

test('a trace joins the commands of one call and never records a password', options, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-calls-'));
  t.after(() => { hooks.currentCall = undefined; rmSync(dir, {recursive:true, force:true}); });
  const traceBrowser = await chromium.launch({env:{BLOOD_TRACE_INPUTS:'1'}});
  t.after(() => traceBrowser.close());
  const context = await traceBrowser.newContext();
  const page = await context.newPage();
  await page.setContent('<input id=name><input id=secret type=password>');
  await context.tracing.start({snapshots:{dom:true, aria:true}});
  await page.fill('#name', 'visible-value');
  await page.fill('#secret', 'hidden-value');
  await page.keyboard.insertText('hidden-insertion');
  await page.focus('#name');
  await page.keyboard.insertText('visible-insertion');
  hooks.currentCall = () => ({id:'pw:api@7', title:'Bounding box', subtitle:"locator('#name')", stack:[{file:'/a.ts', line:3, column:5}]});
  await page.locator('#name').boundingBox();
  hooks.currentCall = undefined;
  await context.tracing.stop({path:join(dir, 'trace.zip')});
  await context.close();

  const zip = await ZipArchive.open(join(dir, 'trace.zip'));
  const text = (await zip.read('trace.trace', 1 << 24)).toString();
  assert.ok(text.includes('visible-value'));
  assert.ok(!text.includes('hidden-value'));
  assert.ok(!text.includes('hidden-insertion'));
  assert.ok(text.includes('visible-insertion'));
  const events = text.trim().split('\n').map(line => JSON.parse(line)).filter(event => event.callId === 'pw:api@7' || event.snapshot?.callId === 'pw:api@7');
  const count = (type, phase) => events.filter(event => event.type === type && (!phase || (event.phase ?? event.snapshot?.phase) === phase)).length;
  assert.equal(count('before'), 1);
  assert.equal(count('after'), 1);
  for (const type of ['frame-snapshot', 'aria-snapshot'])
    assert.deepEqual([count(type, 'before'), count(type, 'after')], [1, 1], type);
  const {title, stack} = events.find(event => event.type === 'before');
  assert.deepEqual({title, stack}, {title:'Bounding box', stack:[{file:'/a.ts', line:3, column:5}]});
});

test('a pause stops the clock of a test', async () => {
  const info = {timeout:150, project:{timeout:150}};
  const clock = new CallbackClock(info);
  await clock.run('test', async () => {
    clock.pause();
    await new Promise(resolve => setTimeout(resolve, 400));
    clock.resume();
  });
  assert.ok(clock.main.elapsed < 150);
  await assert.rejects(clock.run('test', () => new Promise(() => {})), /Test timeout of 150ms exceeded/);
});

test('evaluation arguments and result values in traces require a separate opt-in', options, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-eval-trace-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  for (const enabled of [false, true]) {
    const app = await chromium.launch({env:{BLOOD_TRACE_INPUTS:'1', BLOOD_TRACE_EVALUATIONS:enabled ? '1' : undefined}});
    const path = join(dir, String(enabled) + '.zip');
    try {
      const context = await app.newContext();
      const page = await context.newPage();
      await context.tracing.start();
      await page.evaluate(input => [input, 'synthetic-result'], {label:'synthetic-argument'});
      await page.evaluate(value => value, null);
      await context.tracing.stop({path});
    } finally { await app.close(); }
    const archive = await ZipArchive.open(path);
    const trace = (await archive.read('trace.trace', 1 << 24)).toString();
    if (!enabled) {
      assert.doesNotMatch(trace, /synthetic-(argument|result)/);
      continue;
    }
    const events = trace.trim().split('\n').map(line => JSON.parse(line));
    const actions = events.filter(event => event.method === 'evaluateExpression');
    const result = action => events.find(event => event.type === 'after' && event.callId === action.callId).result.value;
    assert.deepEqual(actions[0].params.arg.value.o, [{k:'label', v:{s:'synthetic-argument'}}]);
    assert.deepEqual(result(actions[0]).a[1], {s:'synthetic-result'});
    assert.deepEqual(actions[1].params.arg.value, {v:'null'});
    assert.deepEqual(result(actions[1]), {v:'null'});
  }
});

test('a worker can prepare a new tab without ever returning a used target', options, async t => {
  const settings = {BLOOD_FRESH_TAB:'1', PW_TEST_REUSE_CONTEXT:'1', TEST_WORKER_INDEX:'0'};
  const previous = Object.keys(settings).map(key => [key, process.env[key]]);
  Object.assign(process.env, settings);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const worker = await chromium.launch();
  t.after(() => worker.close());
  const ids = new Set();
  let contextId, lastPage;
  for (let i = 0; i < 5; ++i) {
    const viewport = {width:800 + i, height:610};
    const context = await worker._newWorkerContextForReuse({viewport});
    contextId ??= context._guid;
    assert.equal(context._guid, contextId);
    const page = context.pages()[0] ?? await context.newPage();
    assert.deepEqual(context.pages(), [page]);
    if (lastPage) {
      assert.ok(lastPage.isClosed());
      await assert.rejects(lastPage.title(), /Test ended|closed/);
    }
    const session = await context.newCDPSession(page);
    const {targetInfo} = await session.send('Target.getTargetInfo');
    await session.detach();
    assert.ok(!ids.has(targetInfo.targetId));
    ids.add(targetInfo.targetId);
    assert.equal(page.url(), 'about:blank');
    await page.goto(origin);
    assert.deepEqual(await page.evaluate(() => [window.name, innerWidth, typeof window.stale]), ['', viewport.width, 'undefined']);
    assert.deepEqual(await stored(page), {cookie:'', local:0, session:0, databases:0, caches:0});
    await page.evaluate(() => {
      window.name = 'old';
      window.stale = true;
      localStorage.old = sessionStorage.old = 'old';
      document.cookie = 'old=1';
      addEventListener('pagehide', () => { localStorage.late = 'late'; });
    });
    if (i === 1) {
      const otherContext = await worker.newContext();
      assert.notEqual(otherContext._guid, contextId);
      const extra = await otherContext.newPage();
      await extra.goto(origin);
      assert.equal(await extra.evaluate(() => localStorage.length), 0);
      await otherContext.close();
    }
    lastPage = page;
    await worker._releaseReusedContext('Test ended.');
  }
});
