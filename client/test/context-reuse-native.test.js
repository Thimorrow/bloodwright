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

test('a reused context keeps none of the previous test', options, async () => {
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

const freshTabs = async (t, fresh = '1') => {
  const settings = {BLOOD_FRESH_TAB:fresh, PW_TEST_REUSE_CONTEXT:'1', TEST_WORKER_INDEX:'0'};
  const previous = Object.keys(settings).map(key => [key, process.env[key]]);
  Object.assign(process.env, settings);
  t.after(() => {
    hooks.testsAhead = undefined;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const worker = await chromium.launch();
  t.after(() => worker.close());
  return worker;
};

test('a worker can prepare a new tab without ever returning a used target', options, async t => {
  const worker = await freshTabs(t);
  const ids = new Set();
  const contexts = new Set();
  let lastPage;
  for (let i = 0; i < 5; ++i) {
    const viewport = {width:800 + i, height:610};
    const context = await worker._newWorkerContextForReuse({viewport});
    contexts.add(context._guid);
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
      assert.ok(!contexts.has(otherContext._guid));
      const extra = await otherContext.newPage();
      await extra.goto(origin);
      assert.equal(await extra.evaluate(() => localStorage.length), 0);
      await otherContext.close();
    }
    lastPage = page;
    await worker._releaseReusedContext('Test ended.');
  }
  assert.equal(contexts.size, 1);
});

test('prepared tabs share a renderer but nothing that a page stored', options, async t => {
  const worker = await freshTabs(t);
  const ids = new Set(), renderers = new Set(), count = 20;
  for (let i = 0; i < count; ++i) {
    // The estimate may also be too low.
    hooks.testsAhead = i < 18 ? 17 - i : 0;
    const context = await worker._newWorkerContextForReuse();
    const page = context.pages()[0] ?? await context.newPage();
    assert.deepEqual(context.pages(), [page]);
    const session = await context.newCDPSession(page);
    ids.add((await session.send('Target.getTargetInfo')).targetInfo.targetId);
    await page.goto(origin);
    assert.deepEqual(await stored(page), {cookie:'', local:0, session:0, databases:0, caches:0});
    assert.deepEqual(await page.evaluate(() => [window.name, history.length, typeof window.stale]), ['', 2, 'undefined']);
    await page.evaluate(() => {
      window.name = 'old'; window.stale = true;
      const write = () => { localStorage.old = sessionStorage.old = 'old'; document.cookie = 'old=1'; };
      write();
      for (const name of ['pagehide', 'visibilitychange', 'unload']) addEventListener(name, write);
      setInterval(write, 0);
    });
    const root = await worker.newBrowserCDPSession();
    const {processInfo} = await root.send('SystemInfo.getProcessInfo');
    for (const {type, id, cpuTime} of processInfo) if (type === 'renderer' && cpuTime > 0.02) renderers.add(id);
    await root.detach();
    await worker._releaseReusedContext('Test ended.');
  }
  assert.equal(ids.size, count);
  assert.ok(renderers.size < count / 2, `${renderers.size} renderers`);
});

for (const closed of [false, true]) test(`scripts of a finished test cannot write into the next one${closed ? ' after it closed its page' : ''}`, options, async t => {
  const worker = await freshTabs(t), contexts = new Set();
  for (let i = 0; i < 12; ++i) {
    hooks.testsAhead = 11 - i;
    const context = await worker._newWorkerContextForReuse();
    contexts.add(context._guid);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(other);
    assert.deepEqual(await stored(page), {cookie:'', local:0, session:0, databases:0, caches:0}, `test ${i}`);
    await page.goto(origin);
    await page.evaluate(url => new Promise(resolve => {
      const frame = document.createElement('iframe');
      Object.assign(frame, {src:url, onload:resolve});
      document.body.append(frame);
    }), other);
    await page.frames()[1].evaluate(() => {
      // A large document takes longer to go away.
      document.body.insertAdjacentHTML('beforeend', '<p>text</p>'.repeat(20000));
      const write = () => { localStorage.old = 'old'; document.cookie = 'old=1'; };
      write();
      setInterval(write, 0);
    });
    if (closed) await page.close();
    await worker._releaseReusedContext('Test ended.');
  }
  // The driver cannot tell when a page that closed by itself has stopped.
  assert.equal(contexts.size, closed ? 12 : 1);
});

for (const [name, spoil] of [
  ['crashed', page => page.goto('chrome://crash').catch(() => {})],
  ['blocked', page => page.evaluate(() => { setTimeout(() => { for (;;); }, 0); })],
  ...process.platform === 'win32' ? [] : [['stopped', async (page, worker) => {
    // A crash that is still being written to disk looks the same.
    const root = await worker.newBrowserCDPSession();
    const times = async () => new Map((await root.send('SystemInfo.getProcessInfo')).processInfo.filter(({type}) => type === 'renderer').map(({id, cpuTime}) => [id, cpuTime]));
    // The next test's tab has a renderer of its own. Only this page's is busy.
    const before = await times();
    await page.evaluate(() => { const end = performance.now() + 100; while (performance.now() < end); });
    const used = [...await times()].map(([id, time]) => [time - (before.get(id) ?? 0), id]).sort(([a], [b]) => b - a);
    process.kill(used[0][1], 'SIGSTOP');
  }]],
]) for (const fresh of ['1', '0']) {
  test(`a ${name} page does not reach the tabs ${fresh === '1' ? 'prepared' : 'kept'} for later tests`, options, async t => {
    const worker = await freshTabs(t, fresh);
    for (let i = 0; i < 4; ++i) {
      hooks.testsAhead = 3 - i;
      const start = performance.now();
      const context = await worker._newWorkerContextForReuse();
      const page = context.pages()[0] ?? await context.newPage();
      await page.goto(origin);
      assert.equal(await page.title(), 'local');
      assert.ok(performance.now() - start < 8000, `test ${i} took ${performance.now() - start} ms`);
      if (i === 1) await spoil(page, worker);
      await worker._releaseReusedContext('Test ended.');
    }
  });
}

test('renderers that crash between two tests only cost the context', options, async t => {
  const worker = await freshTabs(t);
  hooks.testsAhead = 2;
  const first = await worker._newWorkerContextForReuse();
  await (first.pages()[0] ?? await first.newPage()).goto(origin);
  const root = await worker.newBrowserCDPSession();
  const {processInfo} = await root.send('SystemInfo.getProcessInfo');
  await root.detach();
  await worker._releaseReusedContext('Test ended.');
  const send = worker._driver.send;
  let crashes = 0;
  worker._driver.send = async function(method, ...args) {
    if (method === 'context.reset' && !crashes++) {
      for (const {type, id} of processInfo) if (type === 'renderer') process.kill(id, 'SIGKILL');
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return send.call(this, method, ...args);
  };
  hooks.testsAhead = 1;
  const next = await worker._newWorkerContextForReuse();
  assert.ok(crashes);
  assert.notEqual(next._id, first._id);
  assert.equal(worker.contexts().length, 1);
  const page = next.pages()[0] ?? await next.newPage();
  await page.goto(origin);
  assert.equal(await page.title(), 'local');
});

test('a failing context listener reaches the fixture instead of costing the context', options, async t => {
  const worker = await freshTabs(t);
  await worker._newWorkerContextForReuse();
  await worker._releaseReusedContext('Test ended.');
  worker.once('context', () => assert.fail('listener failed'));
  await assert.rejects(worker._newWorkerContextForReuse(), /listener failed/);
  assert.equal(worker.contexts().length, 0);
  await (await worker._newWorkerContextForReuse()).newPage();
});

test('a page can open independent tabs while others are prepared', options, async t => {
  const worker = await freshTabs(t);
  for (let i = 0; i < 2; ++i) {
    hooks.testsAhead = 3 - i;
    const context = await worker._newWorkerContextForReuse();
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin);
    await page.setContent(`<a href="${origin}/linked">link</a>`);
    const [opened] = await Promise.all([context.waitForEvent('page', {timeout:5000}), page.click('a', {modifiers:['ControlOrMeta']})]);
    await opened.waitForLoadState();
    assert.equal(opened.url(), origin + '/linked');
    assert.equal(context.pages().length, 2);
    await worker._releaseReusedContext('Test ended.');
  }
});
