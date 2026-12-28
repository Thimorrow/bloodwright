// Selenium launches against a synthetic hub, and against real grids when
// PWTEST_CHROMEDRIVER and PWTEST_SELENIUM name a driver and the server files.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { chromium, firefox } from '../index.js';
import { channelExecutable } from '../channels.js';
import { hubURL, seleniumArguments, sessionEndpoint, sessionRequest } from '../selenium.js';

const client = new URL('../index.js', import.meta.url).href;
const driver = process.env.PWTEST_CHROMEDRIVER, servers = process.env.PWTEST_SELENIUM;
const native = {skip:!(driver && servers), timeout:60000};
const hasDriver = {skip:!existsSync(process.env.BLOOD_DRIVER || './form-test'), timeout:30000};

function environment(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const saved = process.env[name];
    process.env[name] = value;
    t.after(() => { if (saved === undefined) delete process.env[name]; else process.env[name] = saved; });
  }
}

async function eventually(check, label, timeout = 20000) {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('Timed out waiting for ' + label);
}

async function hub(t, respond) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({method:request.method, url:request.url, headers:request.headers, body});
    await respond(request, response);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return {requests, url:'http://127.0.0.1:' + server.address().port};
}
const reply = (response, value, status = 200) => response.writeHead(status, {'content-type':'application/json'}).end(JSON.stringify({value}));

test('hub URLs stay on this machine', () => {
  assert.equal(hubURL('http://127.0.0.1:4444'), 'http://127.0.0.1:4444/');
  assert.equal(hubURL('http://localhost:4444/wd/hub'), 'http://localhost:4444/wd/hub/');
  for (const url of ['http://192.0.2.1:4444', 'http://grid.example:4444', 'http://127.0.0.1', 'http://a:b@127.0.0.1:4444', 'ws://127.0.0.1:4444', 'http://127.0.0.1:4444/?a=1'])
    assert.throws(() => hubURL(url), /only supports a loopback address/, url);
  assert.throws(() => hubURL('grid'), /not a valid URL/);
});

test('session endpoints never leave the hub host', () => {
  const resolve = capabilities => sessionEndpoint(capabilities, 'http://127.0.0.1:4444/').href;
  assert.equal(resolve({'se:cdp':'ws://172.17.0.1:4445/session/a/se/cdp'}), 'ws://127.0.0.1:4445/session/a/se/cdp');
  assert.equal(resolve({'goog:chromeOptions':{debuggerAddress:'localhost:9222'}}), 'http://127.0.0.1:9222/');
  assert.equal(resolve({'goog:chromeOptions':'192.0.2.1:9222'}), 'http://127.0.0.1:9222/');
  assert.throws(() => resolve({}), /does not offer a CDP endpoint/);
});

test('session requests keep the sandbox and the driver defaults', t => {
  const {capabilities} = sessionRequest(['--site-per-process', '--remote-debugging-port=9333']);
  const {args} = capabilities['goog:chromeOptions'];
  assert.equal(capabilities.browserName, 'chrome');
  assert.deepEqual(args, [...seleniumArguments, '--site-per-process', '--remote-debugging-port=0']);
  assert(!args.some(arg => /sandbox=?$|user-data-dir/.test(arg)));
  const source = readFileSync(new URL('../../browser.blood', import.meta.url), 'utf8');
  const list = source.slice(source.indexOf('executable.clone(), "--remote-debugging-pipe"')).split(']')[0];
  const expected = [...list.matchAll(/"(--[^"]+)"/g)].map(match => match[1])
    .filter(arg => !/^--(remote-debugging-pipe|user-data-dir=.*|no-startup-window)$/.test(arg));
  assert.deepEqual(seleniumArguments, expected);
  environment(t, {SELENIUM_REMOTE_CAPABILITIES:'{"grid:options":{"name":"x"}}', SELENIUM_REMOTE_HEADERS:'{"x-grid":"1"}'});
  assert.deepEqual(sessionRequest().capabilities['grid:options'], {name:'x'});
  assert.deepEqual(sessionRequest().headers, {'x-grid':'1'});
  process.env.SELENIUM_REMOTE_CAPABILITIES = '{"goog:chromeOptions":{"args":["--no-sandbox"]}}';
  assert.throws(() => sessionRequest(), /cannot replace goog:chromeOptions/);
  process.env.SELENIUM_REMOTE_CAPABILITIES = 'nonsense';
  assert.throws(() => sessionRequest(), /must be a JSON object/);
});

test('unsupported launch options fail before a session starts', async t => {
  const {requests, url} = await hub(t, (_, response) => reply(response, {}));
  environment(t, {SELENIUM_REMOTE_URL:url});
  await assert.rejects(firefox.launch(), /only supported by Chromium/);
  await assert.rejects(chromium.launch({args:['--remote-debugging-address=0.0.0.0']}), /Unsupported browser argument/);
  await assert.rejects(chromium.launch({proxy:{server:'http://127.0.0.1:1'}}), /does not support proxy/);
  assert.equal(requests.length, 0);
});

test('a session without a usable endpoint is reported and deleted', hasDriver, async t => {
  const {requests, url} = await hub(t, (_, response) => reply(response, {sessionId:'a/b', capabilities:{}}));
  environment(t, {SELENIUM_REMOTE_URL:url, SELENIUM_REMOTE_HEADERS:'{"x-grid":"1"}'});
  await assert.rejects(chromium.launch(), /does not offer a CDP endpoint/);
  await eventually(() => requests.length === 2, 'session removal');
  assert.deepEqual(requests.map(r => [r.method, r.url, r.headers['x-grid']]), [['POST', '/session', '1'], ['DELETE', '/session/a%2Fb', '1']]);
});

test('hub errors keep their message', hasDriver, async t => {
  const {requests, url} = await hub(t, (_, response) => reply(response, {error:'session not created', message:'Could not start a new session. No slot'}, 500));
  environment(t, {SELENIUM_REMOTE_URL:url + '/wd/hub'});
  await assert.rejects(chromium.launch(), {message:`browserType.launch: Error connecting to Selenium at ${url}/wd/hub/session: Could not start a new session. No slot`});
  assert.equal(requests.length, 1);
});

test('a session created after the launch timeout is still deleted', hasDriver, async t => {
  const {requests, url} = await hub(t, async (request, response) => {
    if (request.method === 'POST') await new Promise(resolve => setTimeout(resolve, 1500));
    reply(response, {sessionId:'late', capabilities:{'se:cdp':'ws://127.0.0.1:1/'}});
  });
  environment(t, {SELENIUM_REMOTE_URL:url});
  await assert.rejects(chromium.launch({timeout:500}), {name:'TimeoutError'});
  await eventually(() => requests.some(r => r.method === 'DELETE'), 'late session removal');
});

test('channels select an installed Chrome and name a missing one', {timeout:30000}, async () => {
  if (process.platform !== 'linux') return;
  for (const [channel, path] of [['chrome', '/opt/google/chrome/chrome'], ['chrome-dev', '/opt/google/chrome-unstable/chrome']]) {
    if (existsSync(path)) assert.equal(channelExecutable('chromium', channel), path);
    else await assert.rejects(chromium.launch({channel}), {message:`Chromium distribution '${channel}' is not found at ${path}`});
  }
  for (const channel of [undefined, 'chromium', 'constructor']) assert.equal(channelExecutable('chromium', channel), undefined);
  assert.equal(channelExecutable('firefox', 'chrome'), undefined);
});

async function grid(t, args, ready) {
  const child = spawn('java', args, {stdio:['ignore', 'pipe', 'pipe'], detached:true});
  const result = {output:''};
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { result.output += data; });
  t.after(async () => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
  });
  await eventually(() => result.output.includes(ready), 'the Selenium server');
  return result;
}

async function freePort() {
  const server = createSocketServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const {port} = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

const versions = {
  3:{jar:'selenium-server-standalone-3.141.59.jar', args:port => ['-host', '127.0.0.1', '-port', port], path:'/wd/hub', ready:'up and running', removed:/Removing session/g},
  4:{jar:'selenium-server-4.11.0.jar', args:port => ['standalone', '--port', port], path:'', ready:'Started Selenium Standalone', removed:/Deleted session/g},
};
for (const [version, {jar, args, path, ready, removed}] of Object.entries(versions)) {
  test(`Selenium ${version} drives a sandboxed browser and ends every session`, native, async t => {
    const port = String(await freePort());
    const server = await grid(t, [`-Dwebdriver.chrome.driver=${driver}`, '-jar', join(servers, jar), ...args(port)], ready);
    const url = `http://127.0.0.1:${port}${path}`;
    environment(t, {SELENIUM_REMOTE_URL:url});
    const ended = count => eventually(() => (server.output.match(removed) ?? []).length === count, count + ' ended sessions');

    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<title>Hello</title><button onclick="document.title=\'Clicked\'">Go</button>');
    await page.click('text=Go');
    assert.equal(await page.title(), 'Clicked');
    if (process.platform === 'linux') {
      const renderers = readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
        try {
          // Other command lines, such as a shell's, can mention the same switches.
          if (basename(readlinkSync(`/proc/${pid}/exe`)) !== 'chrome') return [];
          const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
          return command.includes('--type=renderer') ? [{command, status:readFileSync(`/proc/${pid}/status`, 'utf8')}] : [];
        } catch { return []; }
      });
      assert(renderers.length, 'No Chrome renderer found');
      for (const {command, status} of renderers) {
        assert(!command.includes('--no-sandbox'));
        assert.match(status, /^Seccomp:\s+2$/m);
      }
    }
    // The default context must accept context commands in Google Chrome too.
    const [context] = browser.contexts();
    await context.addCookies([{name:'a', value:'1', url:'http://127.0.0.1:1'}]);
    assert.deepEqual((await context.cookies()).map(cookie => cookie.name), ['a']);
    await browser.close();
    await ended(1);

    // Killing the whole client leaves nobody to call close().
    const child = spawn(process.execPath, ['--input-type=module', '-e',
      `const {chromium} = await import(${JSON.stringify(client)}); await chromium.launch(); console.log('ready'); setInterval(() => {}, 1000);`], {stdio:['ignore', 'pipe', 'inherit']});
    t.after(() => child.kill('SIGKILL'));
    await once(child.stdout, 'data');
    child.kill('SIGKILL');
    await ended(2);
  });
}
