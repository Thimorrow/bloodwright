// Default contexts of browsers which these tests start themselves. Every port is
// a free loopback port and every profile is a new temporary directory.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium, firefox, webkit } from '../index.js';
import { checkLaunchArgs } from '../attachment.js';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'blood-attachment-'));
process.env.TMPDIR = root;
if (process.platform === 'win32') process.env.TEMP = process.env.TMP = root;
test.after(() => rmSync(root, {recursive:true, force:true, maxRetries:5}));
const native = {skip:!process.env.CHROMIUM, timeout:30000};

async function freePort() {
  const server = createSocketServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

async function serve(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function shared(t, args = []) {
  const port = await freePort();
  const browser = await chromium.launch({args:['--remote-debugging-port=' + port, ...args]});
  t.after(() => browser.close().catch(() => {}));
  return {browser, port, endpoint:'http://127.0.0.1:' + port};
}

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Condition was not met: ' + check);
}

test('launch args reject arbitrary feature switches and unsafe flags', async () => {
  assert.deepEqual(checkLaunchArgs('chromium', ['--disable-http2']), ['--disable-http2']);
  assert.deepEqual(checkLaunchArgs('chromium', ['--disable-features=WebMCP']), ['--disable-features=WebMCP']);
  assert.deepEqual(
    checkLaunchArgs('blood', ['--enable-features=WebMCP', '--disable-features=WebMCP', '--page-memory-mb=1024', '--site-per-process']),
    ['--enable-features=WebMCP', '--disable-features=WebMCP', '--page-memory-mb=1024', '--site-per-process'],
  );
  for (const arg of ['--no-sandbox', '--disable-features=Other', '--page-memory-mb=767', '--page-memory-mb=1537', '--remote-debugging-port=9222']) {
    assert.throws(() => checkLaunchArgs('blood', [arg]), /Unsupported browser argument/, arg);
  }
  for (const arg of ['--disable-gpu-sandbox', '--remote-debugging-address=0.0.0.0',
    '--remote-debugging-port', '--remote-debugging-port=', '--remote-debugging-port=65536', '--remote-debugging-port=1 --no-sandbox',
    '--remote-allow-origins=*', '--load-extension=/tmp/x', '--enable-features=WebMCP,Other', '--disable-features=Other', '--page-memory-mb=1024',
    '--use-gl=foo;bar', '--use-gl=', '--window-size=0,0', '--lang=en;rm', '--force-color-profile=hdr', '--no-sandbox --foo']) {
    await assert.rejects(chromium.launch({args:[arg]}), /Unsupported browser argument/, arg);
  }
  for (const rule of ['MAP * 127.0.0.1', 'MAP app.test 192.0.2.1', 'MAP example.com 127.0.0.1',
    'MAP .test 127.0.0.1', 'MAP host.test 127.0.0.1, EXCLUDE real.test', 'MAP a.test 127.0.0.1 --no-sandbox'])
    await assert.rejects(chromium.launch({args:['--host-resolver-rules=' + rule]}), /Unsupported browser argument/);
  await assert.rejects(firefox.launch({ignoreDefaultArgs:['--hide-scrollbars']}), /ignoreDefaultArgs/);
  await assert.rejects(chromium.launch({args:['http://127.0.0.1/']}), /can not specify page/);
  await assert.rejects(chromium.launch({args:['--user-data-dir=/tmp/x']}), /Pass userDataDir parameter/);
  await assert.rejects(chromium.launch({args:'--site-per-process'}), /array of strings/);
  await assert.rejects(firefox.launch({args:['--site-per-process']}), /only supported in Chromium/);
  await assert.rejects(webkit.connectOverCDP('http://127.0.0.1:1'), /only supported in Chromium/);
  await assert.rejects(webkit.launchPersistentContext(''), /only supported in Chromium and Firefox/);
});

test('Firefox can launch and close a temporary persistent context', {skip:!process.env.FIREFOX, timeout:30000}, async () => {
  const context = await firefox.launchPersistentContext('');
  try { assert.ok(context.browser().isConnected()); }
  finally { await context.close(); }
});

test('the driver refuses unsafe args without the client check', {skip:!process.env.CHROMIUM}, async () => {
  const { Driver } = await import('../driver.js');
  const driver = new Driver({engine:'chromium', setup:{args:['--remote-debugging-address=0.0.0.0']}}, () => {});
  // The initial version probe now contacts the driver before newContext.
  await assert.rejects(driver.ready(), /driver exited|closed stdout|EPIPE/);
});

test('connectOverCDP accepts only explicit loopback endpoints', async t => {
  for (const endpoint of ['http://192.0.2.1:9222', 'http://example.com:9222', 'ws://127.0.0.1.example.com:9222/x', 'http://127.0.0.1', 'http://localhost/'])
    await assert.rejects(chromium.connectOverCDP(endpoint), /only supports a loopback address/, endpoint);
  await assert.rejects(chromium.connectOverCDP('9222'), /Invalid URL/);
  await assert.rejects(chromium.connectOverCDP('http://user:secret@127.0.0.1:9222'), /Credentials/);
  await assert.rejects(chromium.connectOverCDP({send() {}}), /transport\.close/);

  const paths = [];
  const url = await serve(t, (req, res) => {
    paths.push(req.url + ' ' + req.headers.foo);
    if (req.url.startsWith('/redirect')) res.writeHead(302, {location:'http://192.0.2.1:9222/json/version/'}).end();
    else if (req.url.startsWith('/remote')) res.end(JSON.stringify({webSocketDebuggerUrl:'ws://192.0.2.1:9222/devtools/browser/x'}));
    else if (req.url.startsWith('/slow')) return;
    else res.writeHead(404).end();
  });
  const headers = {foo:'bar'};
  await assert.rejects(chromium.connectOverCDP(url + '/redirect', {headers}), /Unexpected status 302/);
  await assert.rejects(chromium.connectOverCDP(url + '/remote?a=b', {headers}), /only supports a loopback address/);
  await assert.rejects(chromium.connectOverCDP(url, {headers}), /Unexpected status 404/);
  await assert.rejects(chromium.connectOverCDP(url + '/slow', {headers, timeout:100}), {name:'TimeoutError', message:/Timeout 100ms/});
  assert.deepEqual(paths, ['/redirect/json/version/ bar', '/remote/json/version/?a=b bar', '/json/version/ bar', '/slow/json/version/ bar']);
});

test('persistent profiles must be temporary', async () => {
  const outside = mkdtempSync(join(process.cwd(), '.reference-profile-'));
  try {
    symlinkSync(outside, join(root, 'link'), 'dir');
    for (const path of [homedir(), outside, join(root, 'link'), join(root, 'link', 'nested'), join(root, '..'), root])
      await assert.rejects(chromium.launchPersistentContext(path), /only supports temporary profiles/, path);
    assert.deepEqual(readdirSync(outside), []);
  } finally { rmSync(outside, {recursive:true}); rmSync(join(root, 'link'), {force:true}); }
});

test('a taken debugging port fails without contacting its owner', native, async t => {
  let connections = 0;
  const owner = createSocketServer(() => connections++).listen(0, '127.0.0.1');
  await once(owner, 'listening');
  t.after(() => owner.close());
  await assert.rejects(chromium.launch({args:['--remote-debugging-port=' + owner.address().port]}), /is not available: EADDRINUSE/);
  assert.equal(connections, 0);
});

test('a CDP client uses the default context and leaves the browser running', native, async t => {
  const url = await serve(t, (req, res) => {
    if (req.url === '/cookie') res.setHeader('set-cookie', 'session=synthetic; Path=/');
    res.setHeader('content-type', 'text/html');
    res.end('<title>' + (req.headers.cookie ?? 'no cookie') + '</title>');
  });
  const {browser, endpoint} = await shared(t);
  const first = await chromium.connectOverCDP(endpoint);
  t.after(() => first.close().catch(() => {}));
  assert.match(first.version(), /^\d+\./);
  assert.equal(first.contexts().length, 1);
  const [context] = first.contexts();
  assert.equal(context.browser(), first);
  assert.deepEqual(context.pages(), []);

  // API requests share the default context's cookie jar with its pages.
  assert.equal((await context.request.get(url + '/cookie')).status(), 200);
  const page = await context.newPage();
  await page.goto(url + '/page');
  assert.equal(await page.title(), 'session=synthetic');
  const isolated = await first.newContext();
  const other = await isolated.newPage();
  await other.goto(url + '/page');
  assert.equal(await other.title(), 'no cookie');
  assert.equal(first.contexts().length, 2);
  await first.close();
  assert.equal(first.isConnected(), false);
  assert.equal(browser.isConnected(), true);

  // The default page survives. The disconnected client's own context does not.
  const second = await chromium.connectOverCDP({endpointURL:endpoint + '/'});
  t.after(() => second.close().catch(() => {}));
  const pages = second.contexts()[0].pages();
  assert.deepEqual(pages.map(page => page.url()), [url + '/page']);
  assert.equal(await pages[0].title(), 'session=synthetic');
  const disconnected = new Promise(resolve => second.on('disconnected', resolve));
  let closed = 0;
  second.contexts()[0].on('close', () => closed++);
  await browser.close();
  await disconnected;
  assert.equal(second.isConnected(), false);
  assert.equal(closed, 1);
  assert.equal(pages[0].isClosed(), true);
});

test('CDP clients see pages, popups and closes from each other', native, async t => {
  const {browser, endpoint} = await shared(t);
  const [a, b] = await Promise.all([chromium.connectOverCDP(endpoint), chromium.connectOverCDP(endpoint)]);
  t.after(() => Promise.allSettled([a.close(), b.close()]));
  const [one] = a.contexts(), [two] = b.contexts();
  const announced = two.waitForEvent('page');
  const page = await one.newPage();
  const mirror = await announced;
  await page.setContent('<title>shared</title><button onclick="window.open(\'about:blank\')">open</button>');
  await eventually(async () => await mirror.title() === 'shared');

  const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('button')]);
  assert.equal(await popup.opener(), page);
  await eventually(() => two.pages().length === 2);
  assert.equal(one.pages().length, 2);
  // A context of the launching client also shows up without blocking its page.
  const own = await browser.newPage();
  await own.setContent('<title>launcher</title>');
  await eventually(() => two.pages().length === 3);
  await popup.close();
  await eventually(() => two.pages().length === 2);
  // Both clients receive the same dialog. Neither fails when the other answers.
  await page.evaluate(() => alert('synthetic'));
  assert.equal(await mirror.title(), 'shared');
});

test('unresponsive and crashed pages do not block a new CDP client', native, async t => {
  const url = await serve(t, (req, res) => { res.setHeader('content-type', 'text/html'); res.end('<title>ready</title>'); });
  const {endpoint} = await shared(t, ['--site-per-process']);
  const first = await chromium.connectOverCDP(endpoint);
  t.after(() => first.close().catch(() => {}));
  const [context] = first.contexts();
  const live = await context.newPage();
  await live.goto(url + '/live');
  const crashed = await context.newPage();
  await crashed.goto(url.replace('127.0.0.1', 'localhost') + '/crash');
  let crashes = 0;
  crashed.on('crash', () => crashes++);
  // The Linux Headless Shell can stall in its SIGSEGV handler under
  // seccomp. Terminate this renderer directly and require the real crash
  // notification before testing attachment to its surviving browser.
  const crash = crashed.waitForEvent('crash', {timeout:8000});
  crashed.goto('chrome://kill').catch(() => {});
  assert.equal(await crash, crashed);
  await assert.rejects(crashed.title(), /Page crashed/);
  const busy = await context.newPage();
  await busy.goto(url.replace('127.0.0.1', 'localhost') + '/busy');
  const started = busy.waitForEvent('console', {predicate:message => message.text() === 'busy', timeout:8000});
  const blocked = busy.evaluate(() => { console.log('busy'); const end = Date.now() + 2500; while (Date.now() < end); });
  // Surface an evaluation failure immediately instead of waiting for a missing event.
  await Promise.race([started, blocked.then(() => started)]);

  const second = await chromium.connectOverCDP(endpoint, {maxPageAttachTime:300, timeout:8000});
  t.after(() => second.close().catch(() => {}));
  const [late] = second.contexts();
  assert.deepEqual(late.pages().map(page => page.url()), [url + '/live']);
  const page = await late.waitForEvent('page', {timeout:8000});
  await blocked;
  assert.equal(await live.title(), 'ready');
  assert.equal(crashes, 1);
  assert.match(page.url(), /\/busy$/);
  assert.equal(await page.title(), 'ready');
});

test('persistent contexts keep state in their profile and apply options to the first page', native, async t => {
  const agents = [];
  const url = await serve(t, (req, res) => { agents.push(req.headers['user-agent']); res.setHeader('content-type', 'text/html'); res.end('<title>stored</title>'); });
  const profile = join(root, 'profile', 'nested');
  const context = await chromium.launchPersistentContext(profile, {userAgent:'Blood profile test', locale:'fr-FR', baseURL:url, extraHTTPHeaders:{'x-test':'1'}});
  t.after(() => context.close());
  const [page] = context.pages();
  assert.equal(page.url(), 'about:blank');
  await page.goto('/first');
  assert.equal(agents[0], 'Blood profile test');
  assert.equal(await page.evaluate(() => navigator.language), 'fr-FR');
  await page.evaluate(() => { localStorage.saved = 'kept'; });
  await page.goto('/again');
  let closed = 0;
  context.on('close', () => closed++);
  await context.close();
  await context.close();
  assert.equal(closed, 1);
  assert.equal(context.browser().isConnected(), false);

  const again = await chromium.launchPersistentContext(profile);
  t.after(() => again.close());
  await again.pages()[0].goto(url + '/second');
  assert.equal(await again.pages()[0].evaluate(() => localStorage.saved), 'kept');
  const isolated = await again.browser().newPage();
  await isolated.goto(url + '/isolated');
  assert.equal(await isolated.evaluate(() => localStorage.saved), undefined);
  await again.browser().close();
  assert.equal(again.pages().length, 0);

  const unnamed = await chromium.launchPersistentContext('');
  await unnamed.pages()[0].goto(url + '/third');
  assert.equal(await unnamed.pages()[0].evaluate(() => localStorage.saved), undefined);
  await unnamed.close();
});

test('an ephemeral debugging port is written to a persistent profile', native, async t => {
  const profile = mkdtempSync(join(root, 'port-'));
  const context = await chromium.launchPersistentContext(profile, {args:['--remote-debugging-port=0']});
  t.after(() => context.close());
  const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
  const client = await chromium.connectOverCDP('ws://127.0.0.1:' + port + path);
  assert.equal(client.contexts()[0].pages().length, 1);
  // Closing the default context of a connection only disconnects.
  await client.contexts()[0].close();
  assert.equal(client.isConnected(), false);
  assert.equal(await context.pages()[0].evaluate(() => 1 + 1), 2);
});

test('closed connections leave no temporary driver files', native, () => {
  assert.deepEqual(readdirSync(root).filter(name => name.startsWith('blood-browser')), []);
});

test('headless Chromium can opt back into visible scrollbars without changing other defaults', native, async () => {
  const args = ['--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars'];
  for (const visible of [false, true]) {
    const browser = await chromium.launch({args, ignoreDefaultArgs:visible ? ['--hide-scrollbars'] : false});
    try {
      const page = await browser.newPage();
      await page.setContent('<main style="width:200px;height:40px;overflow:scroll"><div style="height:80px"></div></main>');
      const gutter = await page.locator('main').evaluate(el => el.offsetWidth - el.clientWidth);
      assert.equal(gutter > 0, visible);
    } finally { await browser.close(); }
  }
});

test('Chromium popup uses its own context TLS option on the first request', native, async t => {
  const dir = mkdtempSync(join(root, 'popup-'));
  const key = join(dir,'key.pem'), cert = join(dir,'cert.pem');
  execFileSync('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-keyout',key,'-out',cert,'-subj','/CN=app.local.test'], {stdio:'ignore'});
  const server = createHttpsServer({key:readFileSync(key), cert:readFileSync(cert)}, (req,res) => {
    res.writeHead(200, {'content-type':'text/html'}).end('<title>local popup</title>');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await chromium.launch({args:['--no-proxy-server','--use-mock-keychain',
    '--password-store=basic','--test-third-party-cookie-phaseout',
    '--host-resolver-rules=MAP app.local.test 127.0.0.1, MAP docs.example 127.0.0.1']});
  t.after(() => browser.close());
  const context = await browser.newContext({ignoreHTTPSErrors:true});
  const page = await context.newPage();
  const url = 'https://docs.example:' + server.address().port + '/';
  await page.setContent('<a target="_blank" rel="noopener" href="' + url + '">Open</a>');
  const [popup] = await Promise.all([context.waitForEvent('page', {timeout:5000}), page.click('a')]);
  await popup.waitForLoadState('load', {timeout:5000});
  assert.equal(await popup.title(), 'local popup');
  const strict = await browser.newContext();
  await assert.rejects((await strict.newPage()).goto(url, {timeout:5000}), /CERT_/);
});

test('connectOverCDP with an inspector attached to a terminated shared worker', native, async t => {
  const origin = await serve(t, (req, res) => {
    if (req.url === '/worker.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end('onconnect = event => event.ports[0].postMessage("ready")');
    } else {
      res.setHeader('content-type', 'text/html');
      res.end('<body></body>');
    }
  });
  const {browser, endpoint} = await shared(t);
  const page = await browser.newPage();
  const inspector = await browser.newBrowserCDPSession();
  let workerId;
  inspector.on('Target.targetCreated', ({targetInfo}) => {
    if (targetInfo.type === 'shared_worker') workerId = targetInfo.targetId;
  });
  await inspector.send('Target.setDiscoverTargets', {discover:true});
  await page.goto(origin);
  assert.equal(await page.evaluate(() => new Promise(resolve => {
    window.worker = new SharedWorker('/worker.js');
    window.worker.port.onmessage = event => resolve(event.data);
  })), 'ready');
  await eventually(() => !!workerId);
  await inspector.send('Target.attachToTarget', {targetId:workerId, flatten:true});
  await page.close();
  await eventually(async () => !(await inspector.send('Target.getTargets')).targetInfos.some(info => info.targetId === workerId));
  const connected = await chromium.connectOverCDP(endpoint);
  try {
    const fresh = await connected.contexts()[0].newPage();
    assert.equal(await fresh.evaluate(() => document.readyState), 'complete');
  } finally {
    await connected.close();
  }
});

test('CDP reconnect restores nested frames and OOPIFs follow viewport changes', native, async t => {
  const origin = await serve(t, (req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/') return res.end('<iframe src="' + origin.replace('127.0.0.1', 'localhost') + '/child"></iframe>');
    res.end('<iframe sandbox="allow-scripts" srcdoc="<p>nested</p>"></iframe>');
  });
  const {browser, endpoint} = await shared(t, ['--site-per-process', '--enable-features=IsolateSandboxedIframes']);
  const page = await browser.newPage();
  assert.deepEqual(page.viewportSize(), {width:1280, height:720});
  await page.goto(origin + '/');
  const child = page.frames()[1];
  const inspector = await browser.newBrowserCDPSession();
  const {targetInfos} = await inspector.send('Target.getTargets', {filter:[{type:'iframe'}]});
  assert.ok(targetInfos.some(info => info.targetId === child._id));
  await inspector.detach();
  for (const [width, height] of [[1280, 720], [123, 456]]) {
    if (width !== 1280) await page.setViewportSize({width, height});
    assert.deepEqual(await child.evaluate(([w, h]) => [
      screen.width, screen.height, matchMedia('(device-width: ' + w + 'px)').matches,
      matchMedia('(device-height: ' + h + 'px)').matches, 'ontouchstart' in window,
    ], [width, height]), [width, height, true, true, false]);
  }
  const client = await chromium.connectOverCDP(endpoint);
  t.after(() => client.close());
  const [attached] = client.contexts()[0].pages();
  const [main, remote, nested] = attached.frames();
  assert.equal(remote.parentFrame(), main);
  assert.equal(nested.parentFrame(), remote);
  assert.equal(nested.url(), 'about:srcdoc');
  assert.equal(await nested.evaluate(() => document.body.textContent), 'nested');
});

test('persistent Chromium releases its profile after rejecting a second owner', native, async () => {
  const profile = mkdtempSync(join(root, 'exclusive-'));
  const first = await chromium.launchPersistentContext(profile);
  try {
    await assert.rejects(chromium.launchPersistentContext(profile), /profile is already in use/);
    const page = await first.newPage();
    await page.setContent('<title>still active</title>');
    assert.equal(await page.title(), 'still active');
  } finally { await first.close(); }
  const next = await chromium.launchPersistentContext(profile);
  await next.close();
});
