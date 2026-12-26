import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, firefox, webkit, errors } from '../index.js';

const CLOSED = /Target page, context or browser has been closed/;

const options = name => ({skip:!process.env[name.toUpperCase()], timeout:30000});

test('Chromium performance tracing preserves owner, stream contents and restart', options('chromium'), async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const other = await chromium.launch();
  t.after(() => other.close());
  const foreign = await other.newPage();
  await assert.rejects(browser.startTracing(foreign), /owned by this browser/);
  await assert.rejects(browser.stopTracing(), /not started/);
  await assert.rejects(browser.startTracing(page, {categories:[1]}), /array of strings/);
  const categories = Object.freeze(['blink.user_timing']);
  await browser.startTracing(undefined, {categories});
  await page.evaluate(() => performance.mark('blood-browser-mark'));
  await assert.rejects(browser.startTracing(page), /already recording/);
  const first = await browser.stopTracing();
  assert.ok(Buffer.isBuffer(first));
  assert.ok(JSON.parse(first).traceEvents.some(event => event.name === 'blood-browser-mark'));
  await browser.startTracing(page, {categories, screenshots:true});
  await page.evaluate(() => performance.mark('blood-page-mark'));
  const next = await browser.newPage();
  const second = JSON.parse(await browser.stopTracing());
  assert.ok(second.traceEvents.some(event => event.name === 'blood-page-mark'));
  assert.ok(!second.traceEvents.some(event => event.name === 'blood-browser-mark'));
  assert.equal(await next.evaluate(() => 3), 3);
  await page.close();
  await assert.rejects(browser.startTracing(page), /closed/);
});

async function loopback(t, pages) {
  const server = createServer((request, response) => {
    const [type, body] = pages[request.url] ?? ['text/html', ''];
    response.setHeader('content-type', type);
    response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return server.address().port;
}

async function open(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  return browser;
}

test('chromium sessions interleave replies, events and page commands', options('chromium'), async t => {
  const browser = await open(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  const [first, second] = await Promise.all([context.newCDPSession(page), context.newCDPSession(page.mainFrame())]);
  assert.notEqual(first, second);

  // The first reply needs a later command from the same client.
  const waiting = first.send('Runtime.evaluate', {expression:'new Promise(f => window.finish = f)', awaitPromise:true, returnByValue:true});
  const text = 'é\u2028"\\\n\0 😀'.repeat(2000);
  const echoed = await second.send('Runtime.evaluate', {expression:JSON.stringify(text), returnByValue:true});
  assert.equal(echoed.result.value, text);
  await page.evaluate(() => window.finish('done'));
  assert.equal((await waiting).result.value, 'done');

  // Events reach only the session that enabled their domain, without any page command.
  const seen = [], other = [];
  first.on('Runtime.consoleAPICalled', event => seen.push(event.args[0].value));
  second.on('event', event => other.push(event.method));
  await first.send('Runtime.enable');
  const later = first.waitForEvent('Runtime.consoleAPICalled', {timeout:5000});
  await first.send('Runtime.evaluate', {expression:'setTimeout(() => console.log("tick"), 60)'});
  await later;
  assert.deepEqual(seen, ['tick']);
  assert.deepEqual(other, []);

  await first.detach();
  await assert.rejects(first.detach(), CLOSED);
  await assert.rejects(first.send('Runtime.evaluate', {expression:'1'}), CLOSED);
  assert.equal((await second.send('Runtime.evaluate', {expression:'2'})).result.value, 2);
});

test('chromium session timeouts, cancellation and argument errors leave the session usable', options('chromium'), async t => {
  const browser = await open(t);
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  const slow = {expression:'new Promise(f => setTimeout(f, 150))', awaitPromise:true};
  await assert.rejects(session.send('Runtime.evaluate', slow, {timeout:30}), errors.TimeoutError);
  const reason = Error('stop');
  await assert.rejects(session.send('Runtime.evaluate', slow, {signal:AbortSignal.abort(reason)}),
    error => error.name === 'AbortError' && error.cause === reason);
  await assert.rejects(session.send('Runtime.evaluate', null), /params: expected object/);
  await assert.rejects(session.send(1), /method: expected string/);
  await assert.rejects(session.send('Runtime.evaluate', {}), /Protocol error \(Runtime\.evaluate\)/);
  await page.waitForTimeout(200); // Late replies must not settle a newer call.
  assert.equal((await session.send('Runtime.evaluate', {expression:'3'})).result.value, 3);
  assert.equal(await page.evaluate(() => 4), 4);
});

test('chromium sessions close with their page, context and browser', options('chromium'), async t => {
  const browser = await open(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  const root = await browser.newBrowserCDPSession();
  const session = await context.newCDPSession(page);
  const {targetInfos} = await root.send('Target.getTargets');
  const {targetInfo} = await session.send('Target.getTargetInfo');
  assert.ok(targetInfos.some(info => info.targetId === targetInfo.targetId));

  // Another client can close the target without a page.close() call here.
  const closed = new Promise(resolve => session.once('close', resolve));
  const pending = assert.rejects(session.send('Runtime.evaluate', {expression:'new Promise(() => {})', awaitPromise:true}), CLOSED);
  await root.send('Target.closeTarget', {targetId:targetInfo.targetId});
  assert.equal(await closed, session);
  await pending;

  const next = await context.newPage();
  const second = await context.newCDPSession(next);
  // Targets attached by a session stay private to it and do not disturb the page.
  await second.send('Target.setAutoAttach', {autoAttach:true, waitForDebuggerOnStart:false, flatten:true});
  await next.evaluate(() => new Promise(resolve => {
    const worker = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'])));
    worker.onmessage = resolve;
  }).then(() => 1));
  const lost = new Promise(resolve => second.once('close', resolve));
  await context.close();
  assert.equal(await lost, second);

  const gone = new Promise(resolve => root.once('close', resolve));
  await browser.close();
  assert.equal(await gone, root);
  await assert.rejects(root.send('Browser.getVersion'), CLOSED);
});

test('chromium frame sessions require a separate renderer', options('chromium'), async t => {
  const pages = {};
  const port = await loopback(t, pages);
  pages['/same'] = ['text/html', '<iframe src="/child"></iframe>'];
  pages['/cross'] = ['text/html', `<iframe src="http://localhost:${port}/child"></iframe>`];
  pages['/child'] = ['text/html', '<title>child</title>'];
  const browser = await open(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${port}/same`);
  await assert.rejects(context.newCDPSession(page.frames()[1]), /does not have a separate CDP session/);
  await page.goto(`http://127.0.0.1:${port}/cross`);
  const root = await browser.newBrowserCDPSession();
  const {targetInfos} = await root.send('Target.getTargets', {filter:[{type:'iframe'}]});
  const frame = page.frames()[1];
  if (targetInfos.length) {
    const session = await context.newCDPSession(frame);
    assert.equal((await session.send('Runtime.evaluate', {expression:'document.title'})).result.value, 'child');
  } else {
    // Headless shell keeps these frames in the parent renderer.
    await assert.rejects(context.newCDPSession(frame), /does not have a separate CDP session/);
  }
});

test('chromium coverage spans navigations, keeps sources and restores its domains', options('chromium'), async t => {
  const script = 'function used() { return "é" }\nfunction unused() {}\nused();';
  const port = await loopback(t, {
    '/a': ['text/html', '<link rel=stylesheet href=/a.css><script src=/a.js></script><p>a</p>'],
    '/b': ['text/html', '<p>b</p>'],
    '/a.js': ['text/javascript; charset=utf-8', script],
    '/a.css': ['text/css', 'p { color: red }\n.none { color: blue }'],
  });
  const browser = await open(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  assert.deepEqual(await page.coverage.stopJSCoverage(), []);
  assert.deepEqual(await page.coverage.stopCSSCoverage(), []);
  await assert.rejects(page.coverage.startJSCoverage({resetOnNavigation:1}), /resetOnNavigation: expected boolean/);

  const session = await context.newCDPSession(page);
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  await Promise.all([page.coverage.startJSCoverage({resetOnNavigation:false}), page.coverage.startCSSCoverage({resetOnNavigation:false})]);
  await assert.rejects(page.coverage.startJSCoverage(), /JSCoverage is already enabled/);
  await assert.rejects(page.coverage.startCSSCoverage(), /CSSCoverage is already enabled/);
  await page.goto(`http://127.0.0.1:${port}/a`);
  await page.goto(`http://127.0.0.1:${port}/b`);
  // Style sheets stay listed, but Chromium only reports usage for the current document.
  const kept = await page.coverage.stopCSSCoverage();
  assert.deepEqual(kept.map(entry => new URL(entry.url).pathname), ['/a.css']);
  await page.coverage.stopJSCoverage();

  // Restart both on the same page.
  await Promise.all([page.coverage.startJSCoverage(), page.coverage.startCSSCoverage()]);
  await page.goto(`http://127.0.0.1:${port}/a`);
  const css = await page.coverage.stopCSSCoverage();
  assert.deepEqual(css.map(entry => [new URL(entry.url).pathname, entry.ranges.map(r => entry.text.slice(r.start, r.end))]),
    [['/a.css', ['p { color: red }']]]);
  const js = await page.coverage.stopJSCoverage();
  assert.equal(js.length, 1);
  assert.equal(js[0].source, script);
  const count = name => js[0].functions.find(f => f.functionName === name).ranges[0].count;
  assert.deepEqual([count('used'), count('unused')], [1, 0]);

  // Stopping coverage leaves the client session's own CSS domain enabled.
  const added = session.waitForEvent('CSS.styleSheetAdded', {timeout:5000});
  await page.addStyleTag({content:'p { margin: 0 }'});
  await added;

  await page.coverage.startJSCoverage();
  await page.close();
  await assert.rejects(page.coverage.stopJSCoverage(), /closed/);
  const next = await context.newPage();
  assert.deepEqual(await next.coverage.stopJSCoverage(), []);
});

for (const [name, engine] of Object.entries({firefox, webkit})) {
  test(name + ' rejects CDP sessions and coverage and remains usable', options(name), async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await assert.rejects(browser.newBrowserCDPSession(), /only available in Chromium/);
    await assert.rejects(page.context().newCDPSession(page), /only available in Chromium/);
    await assert.rejects(page.coverage.startJSCoverage(), /only available in Chromium/);
    await assert.rejects(page.coverage.stopCSSCoverage(), /only available in Chromium/);
    assert.equal(await page.evaluate(() => 1 + 1), 2);
  });
}

// Resolves while the synthetic page is stopped in the debugger.
async function stopped(t) {
  const browser = await open(t);
  const context = await browser.newContext();
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('Debugger.enable');
  const paused = new Promise(resolve => session.once('Debugger.paused', resolve));
  const running = page.evaluate(() => { debugger; return 'first'; });
  running.catch(() => {});
  return {browser, context, page, session, running, event:await paused};
}

test('a CDP session resumes the page while another page call is blocked', options('chromium'), async t => {
  const {page, session, running, event} = await stopped(t);
  const blocked = page.evaluate(() => 'second');
  const title = page.title();
  // Let the blocked call reach the driver before the commands that release it.
  await new Promise(resolve => setTimeout(resolve, 200));
  const started = performance.now();
  // Chromium handles resume on another thread, so it can overtake these two.
  const [value] = await Promise.all([
    session.send('Debugger.evaluateOnCallFrame', {callFrameId:event.callFrames[0].callFrameId, expression:'6 * 7'}),
    assert.rejects(session.send('Debugger.unknown'), /Protocol error \(Debugger\.unknown\)/),
  ]);
  assert.equal(value.result.value, 42);
  await session.send('Debugger.resume');
  assert.deepEqual(await Promise.all([running, blocked, title]), ['first', 'second', '']);
  assert.ok(performance.now() - started < 3000);

  // Pausing on the next statement stops the page inside the driver's own call.
  const again = new Promise(resolve => session.once('Debugger.paused', resolve));
  await session.send('Debugger.pause');
  const next = page.evaluate(() => 'third');
  await again;
  await session.send('Debugger.resume');
  assert.equal(await next, 'third');
});

test('detaching a CDP session releases a blocked page call', options('chromium'), async t => {
  const {page, session, running} = await stopped(t);
  const blocked = page.evaluate(() => 'second');
  await new Promise(resolve => setTimeout(resolve, 200));
  await session.detach();
  assert.deepEqual(await Promise.all([running, blocked]), ['first', 'second']);
  await assert.rejects(session.send('Debugger.resume'), CLOSED);
});

for (const target of ['page', 'context', 'browser']) {
  test('closing the ' + target + ' cancels a call blocked by the debugger', options('chromium'), async t => {
    const state = await stopped(t);
    const blocked = assert.rejects(state.page.evaluate(() => 'second'), CLOSED);
    await new Promise(resolve => setTimeout(resolve, 200));
    const started = performance.now();
    await state[target].close();
    await blocked;
    await assert.rejects(state.running, CLOSED);
    assert.ok(performance.now() - started < 3000);
    if (target === 'browser') return;
    const other = await state.browser.newPage();
    assert.equal(await other.evaluate(() => 5), 5);
  });
}
