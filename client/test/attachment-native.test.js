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
import * as engines from '../index.js';
import { chromium, firefox, webkit } from '../index.js';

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
  for (const arg of ['--no-sandbox', '--disable-setuid-sandbox', '--disable-web-security', '--remote-debugging-address=0.0.0.0',
    '--remote-debugging-port', '--remote-debugging-port=', '--remote-debugging-port=65536', '--remote-debugging-port=1 --no-sandbox',
    '--remote-allow-origins=*', '--load-extension=/tmp/x', '--enable-features=WebMCP,Other', '--disable-features=Other']) {
    await assert.rejects(chromium.launch({args:[arg]}), /Unsupported browser argument/, arg);
  }
  for (const rule of ['MAP * 127.0.0.1', 'MAP app.test 192.0.2.1', 'MAP example.com 127.0.0.1',
    'MAP .test 127.0.0.1', 'MAP host.test 127.0.0.1, EXCLUDE real.test', 'MAP a.test 127.0.0.1 --no-sandbox'])
    await assert.rejects(chromium.launch({args:['--host-resolver-rules=' + rule]}), /Unsupported browser argument/);
  for (const ignoreDefaultArgs of [true, ['--enable-automation'], ['--hide-scrollbars','--no-sandbox']])
    await assert.rejects(chromium.launch({ignoreDefaultArgs}), /ignoreDefaultArgs/);
  await assert.rejects(firefox.launch({ignoreDefaultArgs:['--hide-scrollbars']}), /ignoreDefaultArgs/);
  await assert.rejects(chromium.launch({args:['http://127.0.0.1/']}), /can not specify page/);
  await assert.rejects(chromium.launch({args:['--user-data-dir=/tmp/x']}), /Pass the userDataDir parameter/);
  await assert.rejects(chromium.launch({args:'--site-per-process'}), /array of strings/);
  await assert.rejects(firefox.launch({args:['--site-per-process']}), /only supported in Chromium/);
  await assert.rejects(webkit.connectOverCDP('http://127.0.0.1:1'), /only supported in Chromium/);
  await assert.rejects(firefox.launchPersistentContext('', {args:['--site-per-process']}), /only supported in Chromium/);
});

test('the driver refuses unsafe args without the client check', {skip:!process.env.CHROMIUM}, async () => {
  const { Driver } = await import('../driver.js');
  const driver = new Driver({engine:'chromium', setup:{args:['--no-sandbox']}}, () => {});
  // The initial version probe now contacts the driver before newContext.
  await assert.rejects(driver.ready(), /driver exited|closed stdout|EPIPE/);
});

test('connectOverCDP accepts only explicit loopback endpoints', async t => {
  for (const endpoint of ['http://192.0.2.1:9222', 'http://example.com:9222', 'ws://127.0.0.1.example.com:9222/x', 'http://127.0.0.1', 'http://localhost/'])
    await assert.rejects(chromium.connectOverCDP(endpoint), /only supports a loopback address/, endpoint);
  await assert.rejects(chromium.connectOverCDP('chrome'), /Invalid URL/);
  await assert.rejects(chromium.connectOverCDP('remote-debugging://chromium?userDataDir=x'), /Unsupported CDP endpoint protocol/);
  await assert.rejects(chromium.connectOverCDP('http://user:secret@127.0.0.1:9222'), /Credentials/);
  await assert.rejects(chromium.connectOverCDP({send() {}}), /Custom transports/);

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

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:60000};

  test(name + ' persistent contexts keep state in their profile and apply options to the first page', options, async t => {
    const requests = [];
    const url = await serve(t, (req, res) => {
      requests.push(req.headers);
      if (req.url === '/file') res.setHeader('content-disposition', 'attachment; filename=saved.txt');
      res.setHeader('content-type', 'text/html');
      res.end('<title>stored</title><a id=file href=/file>file</a><a id=popup href=/popup target=_blank>popup</a>');
    });
    const profile = join(root, name, 'nested');
    const context = await engines[name].launchPersistentContext(profile, {userAgent:'Blood profile test', locale:'fr-FR', baseURL:url,
      viewport:{width:640, height:480}, extraHTTPHeaders:{'x-test':'1'}});
    t.after(() => context.close());
    assert.equal(context.pages().length, 1);
    const [page] = context.pages();
    assert.equal(page.url(), 'about:blank');
    await page.goto('/first');
    assert.equal(requests[0]['user-agent'], 'Blood profile test');
    assert.equal(requests[0]['x-test'], '1');
    assert.deepEqual(await page.evaluate(() => [navigator.language, innerWidth, innerHeight]), ['fr-FR', 640, 480]);
    await page.evaluate(() => { localStorage.saved = 'kept'; document.cookie = 'page=1; max-age=3600'; });
    await context.addCookies([{name:'added', value:'2', url, expires:Date.now() / 1000 + 3600}]);
    await page.goto('/again');
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.click('#popup')]);
    await popup.waitForLoadState();
    assert.equal(popup.context(), context);
    assert.equal(await popup.evaluate(() => localStorage.saved), 'kept');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#file')]);
    assert.match(readFileSync(await download.path(), 'utf8'), /stored/);
    let closed = 0;
    context.on('close', () => closed++);
    await context.close();
    await context.close();
    assert.equal(closed, 1);
    assert.equal(context.browser().isConnected(), false);

    const again = await engines[name].launchPersistentContext(profile, {baseURL:url});
    t.after(() => again.close());
    const [reopened] = again.pages();
    await reopened.goto('/second');
    assert.equal(await reopened.evaluate(() => localStorage.saved), 'kept');
    assert.deepEqual((await again.cookies()).map(cookie => cookie.name).sort(), ['added', 'page']);
    // An isolated context of the same browser shares nothing with the profile.
    const isolated = await again.browser().newPage();
    await isolated.goto(url + '/isolated');
    assert.equal(await isolated.evaluate(() => localStorage.saved), undefined);
    assert.deepEqual(await isolated.context().cookies(), []);
    assert.equal(again.pages().length, 1);
    await again.clearCookies();
    assert.deepEqual(await again.cookies(), []);
    await again.browser().close();
    assert.equal(again.pages().length, 0);

    const unnamed = await engines[name].launchPersistentContext('');
    await unnamed.pages()[0].goto(url + '/third');
    assert.equal(await unnamed.pages()[0].evaluate(() => localStorage.saved), undefined);
    await unnamed.close();
  });

  test(name + ' leaves no driver files or process behind when a persistent launch fails', options, async t => {
    // Browsers of other processes share the system's temporary directory.
    const own = mkdtempSync(join(root, 'failed-launch-'));
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = own;
    t.after(() => {
      if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
      rmSync(own, {recursive:true, force:true, maxRetries:5});
    });
    const files = () => readdirSync(own).filter(entry => entry.includes('blood-browser'));
    const profile = join(own, name);
    await assert.rejects(engines[name].launchPersistentContext(profile, {timezoneId:'Not/AZone'}), /Invalid timezone/);
    await assert.rejects(engines[name].launchPersistentContext(profile, {executablePath:'/usr/bin/false'}));
    await eventually(() => files().length === 0);
    assert.equal(execFileSync('/bin/ps', ['-axo', 'args'], {encoding:'utf8', maxBuffer:1 << 26}).includes(profile), false);
    // The profile is usable again after both failures.
    const context = await engines[name].launchPersistentContext(profile);
    assert.equal(files().length, 1);
    assert.equal(await context.pages()[0].evaluate(() => 1 + 1), 2);
    await context.close();
    await eventually(() => files().length === 0);
  });
}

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
