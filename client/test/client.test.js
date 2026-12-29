import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from '../index.js';

const driverPath = fileURLToPath(new URL('../fixtures/driver.js', import.meta.url));

async function setup(t, error = '') {
  const dir = mkdtempSync(join(tmpdir(), 'blood-client-'));
  const log = join(dir, 'log');
  const browser = await launchWithEnv({ MOCK_LOG: log, MOCK_ERROR: error, BLOOD_DRIVER: 'unused' },
      { driverPath, executablePath: '/my browser' });
  t.after(async () => {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const requests = () => readFileSync(log, 'utf8').trim().split('\n').map(line => {
    const { method, context, page, selector, value } = JSON.parse(line);
    return [method, context, page, selector, value];
  });
  return { browser, dir, requests };
}

function launchWithEnv(env, options) {
  const original = process.env;
  try {
    process.env = { ...original, ...env };
    return chromium.launch(options);
  } finally {
    process.env = original;
  }
}

test('launch uses BLOOD_DRIVER and reports spawn errors', async () => {
  const browser = await launchWithEnv({ BLOOD_DRIVER: driverPath });
  assert.equal(browser.browserType(), chromium);
  assert.equal(browser.version(), '');
  await browser.close();
  await assert.rejects(chromium.launch({ driverPath: join(driverPath, 'missing') }), /ENOTDIR|ENOENT/);
});

test('a context which cannot prepare its first page leaves nothing behind', async t => {
  const { browser, requests } = await setup(t, 'network.ignoreHTTPSErrors');
  let context;
  browser.on('context', value => context = value);
  const page = new Promise(resolve => browser.once('context', value => value.once('page', resolve)));
  await assert.rejects(browser.newContext({ ignoreHTTPSErrors:true }, undefined, true), /mock error/);
  assert.equal((await page).isClosed(), true);
  assert.equal(context.isClosed(), true);
  assert.deepEqual(browser.contexts(), []);
  assert.equal(browser._driver.pages.size, 0);
  assert.equal(browser._driver.contexts.size, 0);
  assert.equal(requests().filter(([method]) => method === 'closeContext').length, 1);
});

test('page and locator calls send all six fields and convert string results', async t => {
  const { browser, dir, requests } = await setup(t);
  const page = await browser.newPage();
  const path = join(dir, 'a b.png');
  const response = await page.goto('https://example.org');
  assert.equal(response.url(), 'https://example.org/final');
  assert.equal(response.status(), 200);
  assert.equal(await response.request().response(), response);
  assert.equal(await page.urlAsync(), 'https://example.org/final');
  assert.equal(await page.title(), '/my browser');
  const field = page.locator('#field');
  await field.fill('a\nb');
  assert.equal(await field.inputValue(), 'input');
  await page.getByTestId('a"b\\c\n').click();
  assert.equal(await field.textContent(), 'text');
  await field.expectText('text');
  assert.equal(await field.count(), 3);
  assert.equal(await field.isVisible(), true);
  assert.equal(await page.isVisible('.hidden'), false);
  assert.deepEqual(await page.screenshot({ path }), Buffer.from([0, 128, 255]));
  const calls = requests();
  const click = JSON.parse(calls.find(([method]) => method === 'click')[4]);
  assert.ok(Number.isInteger(click.remaining) && click.remaining > 0 && click.remaining <= 30000);
  assert.deepEqual(click, {strict:true, timeout:100, remaining:click.remaining});
  assert.deepEqual(calls, [
    ['newContext', '', '', '', '{"viewport":{"width":1280,"height":720}}'],
    ['newPage', 'c1', '', '', ''],
    ['goto', 'c1', 'p1', '', 'https://example.org'],
    ['url', 'c1', 'p1', '', ''],
    ['title', 'c1', 'p1', '', ''],
    ['fill', 'c1', 'p1', '#field', 'a\nb'],
    ['inputValue', 'c1', 'p1', '#field', ''],
    ['click', 'c1', 'p1', '[data-testid="a\\22 b\\5c c\\a "]', JSON.stringify(click)],
    ['textContent', 'c1', 'p1', '#field', ''],
    ['expectText', 'c1', 'p1', '#field', 'text'],
    ['count', 'c1', 'p1', '#field', ''],
    ['isVisible', 'c1', 'p1', '#field', ''],
    ['isVisible', 'c1', 'p1', '.hidden', ''],
    ['screenshot', 'c1', 'p1', '', path],
  ]);
});

test('Firefox does not reject the requested navigation when an older script navigation fails first', async t => {
  const browser = await firefox.launch({ driverPath, executablePath: '/my firefox' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://example.test/replacement';
  const signal = (name, data) => page._signal({name, data, mainFrame:true, resource:'document'});
  const send = browser._driver.send.bind(browser._driver);
  browser._driver.send = async (method, args) => {
    if (method === 'goto') {
      // Firefox can deliver both the old request and its cancellation after
      // the new command was dispatched, before announcing the new request.
      signal('request', {requestId:'old', navigationId:'script', url:'http://example.test/old', method:'GET'});
      signal('navigationaborted', {navigationId:'script', errorText:'NS_BINDING_ABORTED'});
      signal('navigationpending', {navigationId:'next'});
      signal('requestfailed', {requestId:'old', errorCode:'NS_BINDING_ABORTED'});
      return 'navigation:next';
    }
    if (method === 'events') {
      signal('request', {requestId:'new', navigationId:'next', url, method:'GET'});
      signal('response', {requestId:'new', status:200});
      signal('requestfinished', {requestId:'new'});
      signal('navigation', {navigationId:'next', url});
      signal('load', {});
      return '';
    }
    return send(method, args);
  };
  assert.equal((await page.goto(url, {timeout:2000})).url(), url);
  assert.equal(page.url(), url);
});

test('Firefox reports a lost evaluation context on the next poll as a navigation', async t => {
  const browser = await firefox.launch({ driverPath, executablePath: '/my firefox' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await assert.rejects(page.evaluate(() => new Promise(() => {})), /navigation.*Failed to find execution context/);
  assert.equal(await page.content(), '');
});

test('large requests and failures preserve invocation order', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const html = 'ü\n"'.repeat(100_000);
  const [, , content] = await Promise.all([
    page.setContent(html),
    assert.rejects(page.click('.missing'), /click: mock error/),
    page.content(),
  ]);
  assert.equal(content, html);
});

test('owned pages close their context and shared pages close independently', async t => {
  const { browser, requests } = await setup(t);
  const [owned, context] = await Promise.all([browser.newPage(), browser.newContext()]);
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  assert.deepEqual(browser.contexts(), [owned.context(), context]);
  assert.deepEqual(context.pages(), [first, second]);
  await assert.rejects(owned.context().newPage(), /newContext/);
  await Promise.all([owned.close(), owned.close(), first.close()]);
  assert.ok(owned.context().isClosed());
  assert.ok(first.isClosed());
  assert.deepEqual(context.pages(), [second]);
  assert.deepEqual(browser.contexts(), [context]);
  await Promise.all([context.close(), context.close(), second.close()]);
  assert.ok(second.isClosed());
  await assert.rejects(second.title(), /closed/);
  await assert.rejects(context.newPage(), /closed/);
  await Promise.all([browser.close(), browser.close()]);
  assert.ok(browser.isClosed());
  assert.deepEqual(requests(), [
    ['newContext', '', '', '', '{"viewport":{"width":1280,"height":720}}'],
    ['newPage', 'c1', '', '', ''],
    ['newContext', '', '', '', '{"viewport":{"width":1280,"height":720}}'],
    ['newPage', 'c2', '', '', ''],
    ['newPage', 'c2', '', '', ''],
    ['closeContext', 'c1', '', '', ''],
    ['closePage', 'c2', 'p2', '', ''],
    ['closeContext', 'c2', '', '', ''],
    ['closeBrowser', '', '', '', ''],
  ]);
});

test('failed page creation releases its owned context', async t => {
  const { browser, requests } = await setup(t, 'newPage');
  await assert.rejects(browser.newPage(), /newPage: mock error/);
  assert.deepEqual(browser.contexts(), []);
  assert.deepEqual(requests().at(-1), ['closeContext', 'c1', '', '', '']);
});

test('failed shutdown still stops the driver and closes all pages', async t => {
  const { browser } = await setup(t, 'closeBrowser');
  const page = await browser.newPage();
  await assert.rejects(browser.close(), /closeBrowser: mock error/);
  assert.ok(page.isClosed());
  assert.ok(page.context().isClosed());
  assert.equal(browser.isConnected(), false);
});

for (const selector of ['.exit', '.bad-id', '.bad-json']) {
  test(`driver failure rejects current and queued requests (${selector})`, async t => {
    const { browser } = await setup(t);
    const page = await browser.newPage();
    await Promise.all([assert.rejects(page.click(selector), /Blood driver/), assert.rejects(page.content())]);
    await browser.close();
    assert.ok(page.isClosed());
  });
}

test('closing stdout between requests disconnects the browser', {timeout:5000}, async t => {
  // A Windows named pipe has no half-close. Deliver EOF on the parent
  // stream while keeping the fixture process and its stdin alive.
  let child;
  if (process.platform === 'win32') {
    const spawn = ChildProcess.prototype.spawn;
    t.mock.method(ChildProcess.prototype, 'spawn', function(options) {
      if (options.args.includes(driverPath)) child = this;
      return spawn.call(this, options);
    });
  }
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const disconnected = new Promise(resolve => browser.once('disconnected', resolve));
  await page.click('.end-output');
  if (process.platform === 'win32') {
    assert.equal(child.exitCode, null);
    child.stdout.push(null);
  }
  assert.equal(await disconnected, browser);
  assert.ok(browser.isClosed());
  assert.ok(page.isClosed());
});

test('shutdown stops a driver with an unanswered request', { timeout: 10000 }, async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await Promise.all([
    assert.rejects(page.click('.hang'), /shutdown timed out/),
    assert.rejects(browser.close(), /shutdown timed out/),
  ]);
  assert.ok(browser.isClosed());
});

test('a renderer crash cancels pending waits once and leaves sibling tabs usable', async t => {
  const { browser } = await setup(t);
  const context = await browser.newContext();
  const first = await context.newPage();
  const other = await context.newPage();
  const calls = [];
  first.on('crash', page => calls.push(page));
  const pending = assert.rejects(first.waitForEvent('response'), /Page crashed/);
  const observed = first.waitForEvent('crash');
  const closed = first.waitForEvent('close');
  first._signal({event:'signal', name:'crash', data:{}});
  first._signal({event:'signal', name:'crash', data:{}});
  await pending;
  assert.equal(await observed, first);
  assert.deepEqual(calls, [first]);
  assert.equal(first.listenerCount('response'), 0);
  assert.deepEqual(context.pages(), [first, other]);
  assert.equal(first.isClosed(), false);
  await assert.rejects(first.waitForEvent('request'), /Page crashed/);
  await assert.rejects(first.title(), /Page crashed/);
  assert.equal(await other.title(), '/my browser');
  await first.close();
  assert.equal(await closed, first);
  assert.deepEqual(context.pages(), [other]);
});

test('concurrent readers share one page poll and release it on either outcome', async t => {
  const { browser } = await setup(t);
  const driver = browser._driver;
  const context = await browser.newContext();
  const first = await context.newPage();
  const sibling = await context.newPage();
  const operations = [];
  const block = Promise.withResolvers();
  const read = page => driver.readEvents(page, () => {
    operations.push(page);
    return page === first ? block.promise : 'sibling';
  });
  const shared = Array.from({length:20}, () => read(first));
  const other = read(sibling);
  assert.equal(new Set(shared).size, 1);
  const action = driver.run(() => operations.push('action'));
  block.reject(Error('poll rejected'));
  const settled = await Promise.allSettled(shared);
  assert.ok(settled.every(r => r.status === 'rejected' && r.reason.message === 'poll rejected'));
  assert.equal(await other, 'sibling');
  await action;
  assert.deepEqual(operations, ['action', first, sibling]);
  assert.equal(await driver.readEvents(first, () => 'recovered'), 'recovered');
  assert.equal(await driver.readEvents(first, () => 'fresh'), 'fresh');
});

test('listeners drain buffered browser messages before the next timer and stop when removed', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const send = browser._driver.send.bind(browser._driver);
  let polls = 0, calls = 0;
  browser._driver.send = async (method, args) => {
    if (method !== 'events') return send(method, args);
    if (++polls === 2) page._signal({name:'load', data:{}});
    return 'more';
  };
  page.once('load', () => ++calls);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(polls, 2);
});

test('late Firefox aborts cannot unlock an inspector read during a replacement navigation', async t => {
  const browser = await firefox.launch({ driverPath, executablePath:'/my firefox' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const read = () => page.mainFrame().nonStallingRawEvaluateInExistingMainContext('1');
  const signal = (name, data) => page._signal({name, data, mainFrame:true, resource:'document'});
  const request = id => signal('request', {requestId:id, navigationId:id, method:'GET', url:'http://example.test/' + id});
  const abort = id => signal('navigationaborted', {navigationId:id, errorText:'NS_BINDING_ABORTED'});
  // The new network request can precede or follow the navigation event.
  for (const requestFirst of [true, false]) {
    const old = 'old-' + requestFirst, current = 'current-' + requestFirst;
    signal('navigationpending', {navigationId:old});
    request(old);
    if (requestFirst) request(current);
    else signal('navigationpending', {navigationId:current});
    abort(old);
    signal('requestfailed', {requestId:old, errorCode:'NS_BINDING_ABORTED'});
    await assert.rejects(read(), /currently attempting a navigation/);
    if (requestFirst) signal('navigationpending', {navigationId:current});
    else request(current);
    await assert.rejects(read(), /currently attempting a navigation/);
    abort(current);
    signal('requestfailed', {requestId:current, errorCode:'NS_BINDING_ABORTED'});
    assert.equal(await read(), undefined); // The mock driver returns an empty value.
  }
});

test('Firefox keeps resources announced before the commit of their document', async t => {
  const browser = await firefox.launch({ driverPath, executablePath:'/my firefox' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const signal = (name, requestId, resource = 'stylesheet', data = {}) =>
    page._signal({name, resource, mainFrame:true, data:{requestId, method:'GET', url:'http://example.test/' + requestId, ...data}});
  const commit = navigationId => page._signal({name:'navigation', mainFrame:true, data:{navigationId, url:'http://example.test/'}});
  const failures = async () => Object.fromEntries((await page.requests()).map(r => [new URL(r.url()).pathname.slice(1), !!r.failure()]));
  signal('request', 'first', 'document', {navigationId:'n1'});
  signal('response', 'first', 'document', {status:200, headers:[]});
  commit('n1');
  signal('request', 'old');
  signal('request', 'second', 'document', {navigationId:'n2'});
  signal('request', 'old-late');
  signal('response', 'second', 'document', {status:200, headers:[]});
  signal('request', 'early');
  commit('n2');
  signal('response', 'early', 'stylesheet', {status:200, headers:[]});
  signal('requestfinished', 'early');
  assert.deepEqual(await failures(), {first:true, old:true, second:false, 'old-late':true, early:false});
  signal('request', 'open');
  signal('request', 'third', 'document', {navigationId:'n3'});
  signal('response', 'third', 'document', {status:200, headers:[]});
  commit('n3');
  assert.equal((await failures()).open, true);
});

test('hidden preflights do not evict a real route or its pending response headers', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const url = 'http://example.test/data';
  const request = {url, method:'GET', headers:{}};
  const held = page._routeRequest({networkId:'held', resource:'fetch', request});
  const signal = (name, requestId, data = {}, resource = 'fetch') =>
    page._networkSignal({name, resource, data:{requestId, ...data}});
  signal('responseheaders', 'held', {headers:{'X-Early':'retained'}});
  // Cross the limit on out-of-order protocol packets with completed,
  // internal CORS exchanges while a visible request is waiting for its id.
  for (let i = 0; i < 220; i++) {
    const id = 'internal-' + i;
    const cors = {url, method:'OPTIONS', headers:{'Access-Control-Request-Method':'POST'}};
    signal('requestheaders', id, {headers:cors.headers});
    page._routeRequest({networkId:id, resource:'preflight', request:cors});
    signal('request', id, {request:cors}, 'other');
    signal('responseheaders', id, {headers:{'Access-Control-Allow-Origin':'*'}});
    signal('requestfinished', id);
  }
  signal('request', 'held', {request});
  signal('response', 'held', {response:{status:200, headers:{}}});
  signal('requestfinished', 'held');
  const recent = await page.requests();
  assert.equal(recent.length, 1);
  assert.ok(recent[0] === held, 'the route and event must expose the same Request');
  assert.equal(await (await held.response()).headerValue('x-early'), 'retained');
});

test('background listeners share the browser pipe without sharing page errors', async t => {
  const { browser } = await setup(t);
  const first = await browser.newPage();
  const second = await browser.newPage();
  const driver = browser._driver;
  const send = driver.send.bind(driver);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const polls = [];
  driver.send = async (method, args) => {
    if (method !== 'events') return send(method, args);
    polls.push(args.page);
    if (polls.length === 1) {
      entered.resolve();
      return release.promise;
    }
    second._signal({name:'load', data:{}});
    return '';
  };
  const noop = () => {};
  first.on('load', noop);
  second.on('load', noop);
  await entered.promise;
  first.off('load', noop);
  second.off('load', noop);
  release.reject(Error('first page failed'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(polls, [first._id]);
  await assert.rejects(first.title(), /first page failed/);
  assert.equal(await second.title(), '/my browser');
  await first.close();
  assert.equal(await second.waitForEvent('load', {timeout:1000}), second);
  assert.deepEqual(polls, [first._id, second._id]);
});

test('a child with no current world reads the next browser event before probing again', async t => {
  const browser = await firefox.launch({driverPath, executablePath:'/my firefox'});
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://example.test/child';
  page._attachFrame('child', 'root', [0]);
  const child = page.frames()[1];
  const send = browser._driver.send.bind(browser._driver);
  let events = 0, probes = 0;
  browser._driver.send = async (method, args) => {
    if (method === 'frame.goto') return '';
    if (method === 'handle.inFrame') {
      // The old execution context has gone. This command fails locally,
      // without reading any packets from the browser.
      if (++probes === 1) throw Error('handle.inFrame: Frame was detached');
      assert.ok(events, 'the browser must be read while the frame has no world');
      return JSON.stringify({ok:true, value:{a:[url,'complete'], id:1}});
    }
    if (method === 'events') {
      events++;
      page._signal({name:'childnavigation', data:{frameId:'child', url}});
      return '';
    }
    return send(method, args);
  };
  await child.goto(url, {timeout:1000});
  assert.equal(child.url(), url);
  assert.equal(probes, 2);
  assert.equal(events, 1);
});

test('driver line framing preserves raw U+2028 and U+2029 inside JSON payloads', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const text = 'line\u2028sep\u2029end';
  await page.setContent(text);
  assert.equal(await page.content(), text);
});
