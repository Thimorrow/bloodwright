import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { chromium } from '../index.js';
import { hooks } from '../instrumentation.js';

const options = {skip:!process.env.CHROMIUM, timeout:40000};
const settings = {PW_TEST_REUSE_CONTEXT:'1', TEST_WORKER_INDEX:'0', BLOOD_CLICK_ACK:'1', BLOOD_ADAPTIVE_CLICKS:'1', BLOOD_FRESH_TAB:undefined};
const previous = Object.keys(settings).map(key => [key, process.env[key]]);
const assign = entries => { for (const [key, value] of entries) if (value === undefined) delete process.env[key]; else process.env[key] = value; };
let browser, server, origin, other, headers;

before(async () => {
  if (options.skip) return;
  assign(Object.entries(settings));
  server = createServer((request, response) => {
    if (request.url === '/') headers = request.headers;
    if (request.url === '/file') return response.writeHead(200, {'content-disposition':'attachment; filename=a.txt'}).end('text');
    response.writeHead(200, {'content-type':'text/html'}).end('<title>local</title>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port;
  other = 'http://localhost:' + server.address().port;
  browser = await chromium.launch();
});
after(async () => { hooks.testsAhead = undefined; await browser?.close(); server?.close(); assign(previous); });

const state = page => page.evaluate(async () => ({
  cookie:document.cookie, local:localStorage.length, session:sessionStorage.length, name:window.name, history:history.length,
  size:[innerWidth, innerHeight], agent:navigator.userAgent, language:navigator.language, dark:matchMedia('(prefers-color-scheme: dark)').matches,
  print:matchMedia('print').matches, online:navigator.onLine, now:Math.abs(performance.timeOrigin + performance.now() - Date.now()) < 5000,
  injected:[typeof window.injected, typeof window.binding, typeof window.stale],
  place:(await navigator.permissions.query({name:'geolocation'})).state, hovered:document.querySelectorAll(':hover').length,
}));

// Two contexts take turns, so what one test leaves behind reaches the test after the next.
async function rounds(count, spoil) {
  let clean;
  for (let i = 0; i < count; ++i) {
    hooks.testsAhead = count - 1 - i;
    const context = await browser._newWorkerContextForReuse();
    const page = context.pages()[0] ?? await context.newPage();
    assert.deepEqual(context.pages(), [page]);
    assert.equal(page.url(), 'about:blank');
    await page.goto(origin);
    const seen = {...await state(page), sent:headers['x-test']};
    clean ??= seen;
    assert.deepEqual(seen, clean, `test ${i}`);
    assert.deepEqual([seen.cookie, seen.local, seen.session, seen.name, seen.history], ['', 0, 0, '', 2]);
    // The page has to accept input and new windows again.
    await page.setContent('<input><button onclick="this.textContent = document.querySelector(\'input\').value">go</button>');
    await page.fill('input', 'text');
    await page.click('button');
    assert.equal(await page.textContent('button'), 'text');
    await spoil(page, context, i);
    await browser._releaseReusedContext('Test ended.');
  }
}

test('an unchanged tab stays for later tests', options, async () => {
  const root = await browser.newBrowserCDPSession(), targets = new Set();
  await rounds(8, async () => {
    for (const {type, url, targetId} of (await root.send('Target.getTargets')).targetInfos)
      if (type === 'page' && url.startsWith(origin)) targets.add(targetId);
  });
  await root.detach();
  assert.ok(targets.size <= 4, `${targets.size} tabs`);
});

const cases = {
  'storage which it writes until the end': page => page.evaluate(() => {
    window.name = 'old'; window.stale = true;
    const write = () => { localStorage.old = sessionStorage.old = 'old'; document.cookie = 'old=1'; };
    write(); setInterval(write, 0);
    for (const name of ['pagehide', 'visibilitychange', 'unload']) addEventListener(name, write);
  }),
  'session storage behind a blank page': async page => {
    await page.evaluate(() => { sessionStorage.old = 'old'; });
    await page.goto('about:blank');
  },
  'session storage of two origins': async page => {
    for (const url of [other, origin]) { await page.goto(url); await page.evaluate(() => { sessionStorage.old = 'old'; }); }
  },
  'scripts, bindings and routes': async (page, context) => {
    await page.addInitScript(() => { window.injected = true; });
    await context.exposeFunction('binding', () => 1);
    await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<title>routed</title>'}));
  },
  'emulated settings': async (page, context) => {
    await page.setViewportSize({width:640, height:480});
    await page.emulateMedia({colorScheme:'dark', media:'print'});
    await page.setExtraHTTPHeaders({'x-test':'old'});
    await context.setOffline(true);
  },
  'a position': async (page, context) => {
    await context.grantPermissions(['geolocation'], {origin});
    await context.setGeolocation({latitude:1, longitude:2});
    assert.equal(await page.evaluate(() => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(at => resolve(at.coords.latitude), reject))), 1);
  },
  'a fake clock': async page => { await page.clock.install({time:0}); await page.goto(origin); },
  'settings from its own protocol session': async (page, context) => {
    const session = await context.newCDPSession(page);
    await session.send('Emulation.setUserAgentOverride', {userAgent:'old', acceptLanguage:'fr'});
  },
  'a popup': async page => {
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(url => { sessionStorage.old = 'old'; window.open(url); }, origin)]);
    await popup.waitForLoadState();
  },
  'a page which refuses to leave': async page => {
    await page.evaluate(() => addEventListener('beforeunload', event => { event.preventDefault(); sessionStorage.old = 'old'; }));
    await page.click('button');
  },
  'an open dialog': async page => {
    const shown = new Promise(resolve => page.once('dialog', resolve));
    await page.evaluate(() => { setTimeout(() => alert('old'), 0); });
    await shown;
  },
  'a pressed button and key': async page => {
    await page.mouse.move(20, 10);
    await page.mouse.down();
    await page.keyboard.down('Shift');
  },
  'a download': async page => {
    const [download] = await Promise.all([page.waitForEvent('download'), page.evaluate(() => { location.href = '/file'; })]);
    assert.ok(await download.path());
  },
};
for (const [name, spoil] of Object.entries(cases)) test('a kept tab does not pass on ' + name, options, () => rounds(5, spoil));

test('a position of one test does not answer the next one', options, async () => {
  for (let i = 0; i < 4; ++i) {
    hooks.testsAhead = 3 - i;
    const context = await browser._newWorkerContextForReuse();
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin);
    await context.grantPermissions(['geolocation'], {origin});
    const latitude = await page.evaluate(() => new Promise(resolve => navigator.geolocation.getCurrentPosition(at => resolve(at.coords.latitude), () => resolve(-1), {timeout:300})));
    assert.equal(latitude, -1, `test ${i}`);
    await context.setGeolocation({latitude:7, longitude:2});
    await browser._releaseReusedContext('Test ended.');
  }
});

test('a confirmed click has finished its default action', options, async () => {
  const context = await browser.newContext(), page = await context.newPage();
  const load = async html => { await page.goto(origin); await page.setContent(html); };
  await load(`<form action="/sent"><input name=a value=1><button>send</button></form>`);
  await page.click('button');
  await page.waitForURL('**/sent?a=1');
  await load(`<form onsubmit="event.preventDefault(); document.title = 'kept'"><button>send</button></form>`);
  await page.click('button');
  assert.equal(await page.title(), 'kept');
  await load(`<button onclick="event.stopImmediatePropagation(); document.title = 'stopped'">stop</button>`);
  await page.click('button');
  assert.equal(await page.title(), 'stopped');
  await load(`<div id=list></div><script>const draw = on => { list.innerHTML = '<label><input type=checkbox ' + (on ? 'checked' : '') + '>item</label>'; list.querySelector('input').onchange = e => draw(e.target.checked); }; draw(false)</script>`);
  await page.check('input');
  assert.equal(await page.isChecked('input'), true);
  await page.uncheck('input');
  assert.equal(await page.isChecked('input'), false);
  await page.click('label');
  assert.equal(await page.isChecked('input'), true);
  await load(`<input type=checkbox oninput="window.addEventListener('change', event => { event.target.checked = false; }, {once:true})">`);
  await assert.rejects(page.check('input'), /did not change its state/);
  await load(`<input onchange="document.title = this.value"><button>go</button>`);
  await page.fill('input', 'filled');
  await page.click('button');
  assert.equal(await page.title(), 'filled');
  await load(`<button onclick="document.title = String(confirm('sure?'))">ask</button>`);
  page.once('dialog', dialog => dialog.accept());
  await page.click('button');
  assert.equal(await page.title(), 'true');
  await context.close();
});

test('every reused context keeps the proxy of its test', options, async t => {
  const login = 'Basic ' + Buffer.from('user:secret').toString('base64');
  const proxy = createServer((request, response) => {
    if (request.headers['proxy-authorization'] !== login) return response.writeHead(407, {'proxy-authenticate':'Basic realm="proxy"'}).end();
    response.writeHead(200, {'content-type':'text/html'}).end('<title>proxied</title>');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const through = {proxy:{server:'127.0.0.1:' + proxy.address().port, username:'user', password:'secret'}};
  for (const order of [[through, through, through, through], [{}, {}, through, through, through, {}, {}]]) {
    const worker = await chromium.launch();
    t.after(() => worker.close());
    for (const [i, settings] of order.entries()) {
      hooks.testsAhead = order.length - 1 - i;
      const context = await worker._newWorkerContextForReuse(settings);
      const page = context.pages()[0] ?? await context.newPage();
      // Nothing answers at this address without the proxy.
      await page.goto(settings.proxy ? 'http://proxied.test/' : origin);
      assert.equal(await page.title(), settings.proxy ? 'proxied' : 'local', `test ${i}`);
      await worker._releaseReusedContext('Test ended.');
    }
  }
});

test('a browser protocol session does not pass its settings on', options, async t => {
  const own = browser;
  browser = await chromium.launch();
  t.after(async () => { await browser.close(); browser = own; });
  await rounds(6, async (page, context, i) => {
    // A download would renew the settings of its context.
    if (i > 3) await cases['a download'](page);
    // It stays attached after the test.
    const root = await browser.newBrowserCDPSession();
    await root.send('Browser.setDownloadBehavior', {behavior:'deny', browserContextId:context._id});
    const {targetId} = (await root.send('Target.getTargets')).targetInfos.find(info => info.type === 'page' && info.browserContextId === context._id && info.url.startsWith(origin));
    const {sessionId} = await root.send('Target.attachToTarget', {targetId, flatten:false});
    for (const [id, method, params] of [[1, 'Page.enable', {}], [2, 'Page.addScriptToEvaluateOnNewDocument', {source:'window.stale = true'}]])
      await root.send('Target.sendMessageToTarget', {sessionId, message:JSON.stringify({id, method, params})});
  });
});
