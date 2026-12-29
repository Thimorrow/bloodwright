import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.BLOOD_UPSTREAM_REFERENCE = '1';
process.env.BLOOD_UPSTREAM_URL = 'http://127.0.0.1';
const { chromium } = await import('../index.js');

test('launch defaults pass through validation for ordinary and persistent browsers', async t => {
  const defaults = chromium._playwright._defaultLaunchOptions;
  t.after(() => { delete defaults.args; });
  defaults.args = ['--remote-debugging-address=0.0.0.0'];
  await assert.rejects(chromium.launch(), /Unsupported browser argument/);
  await assert.rejects(chromium.launchPersistentContext(''), /Unsupported browser argument/);
  assert.deepEqual(defaults.args, ['--remote-debugging-address=0.0.0.0']);
});

test('headed launch checks the requested Linux display before starting the driver', {
  skip:process.platform !== 'linux',
}, async () => {
  await assert.rejects(chromium.launch({headless:false, env:{}}), /XServer.*xvfb-run/);
  await assert.rejects(chromium.launchServer({headless:false, env:{}}), /XServer.*xvfb-run/);
});

test('headed mode opens the full Chromium build with its sandbox', {
  skip:!process.env.CHROMIUM_HEADED || !process.env.DISPLAY, timeout:20000,
}, async () => {
  const browser = await chromium.launch({headless:false});
  try {
    const page = await browser.newPage();
    assert.doesNotMatch(await page.evaluate(() => navigator.userAgent), /Headless/);
    assert.deepEqual(page.viewportSize(), {width:1280, height:720});
    const commands = readdirSync('/proc').filter(name => /^\d+$/.test(name)).flatMap(pid => {
      try { return [readFileSync('/proc/' + pid + '/cmdline', 'utf8')]; } catch { return []; }
    }).filter(line => line.startsWith(process.env.CHROMIUM_HEADED));
    assert.ok(commands.length);
    assert.ok(commands.every(line => !line.includes('--no-sandbox')));
  } finally { await browser.close(); }
});

test('a launch executable overrides the configured default without changing lookup', {
  skip:!process.env.CHROMIUM, timeout:15000,
}, async t => {
  const executable = chromium.executablePath();
  const defaults = chromium._playwright._defaultLaunchOptions;
  defaults.executablePath = join(tmpdir(), 'missing-browser');
  t.after(() => { delete defaults.executablePath; });
  const browser = await chromium.launch({executablePath:executable});
  try {
    assert.match(browser.version(), /^\d+\./);
    assert.equal(chromium.executablePath(), executable);
    assert.equal(defaults.executablePath, join(tmpdir(), 'missing-browser'));
  } finally {
    await browser.close();
  }
});

test('a stalled close releases the real browser profile and disconnects once', {
  skip:!process.env.CHROMIUM, timeout:15000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-close-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(dir, {recursive:true, force:true, maxRetries:5});
  });
  let attempts = 0;
  const browser = await chromium.launch({
    __testHookGracefullyClose() { ++attempts; return new Promise(() => {}); },
    __testHookBrowserCloseTimeout:50,
  });
  let disconnected = 0;
  browser.on('disconnected', () => ++disconnected);
  const profiles = () => readdirSync(dir).filter(name => name.includes('blood-browser'));
  try {
    assert.equal(profiles().length, 1);
    await Promise.all([browser.close(), browser.close()]);
    assert.equal(attempts, 1);
    assert.equal(disconnected, 1);
    assert.equal(browser.isConnected(), false);
    assert.deepEqual(profiles(), []);
  } finally {
    await browser.close();
  }
});

test('Selenium launch rejects unsafe destinations and switches before opening a session', async t => {
  const { firefox } = await import('../index.js');
  const previous = process.env.SELENIUM_REMOTE_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.SELENIUM_REMOTE_URL;
    else process.env.SELENIUM_REMOTE_URL = previous;
  });
  process.env.SELENIUM_REMOTE_URL = 'http://grid.example:4444/';
  await assert.rejects(chromium.launch(), /loopback/);
  process.env.SELENIUM_REMOTE_URL = 'http://127.0.0.1:4444/wd/hub';
  await assert.rejects(firefox.launch(), /only supported by Chromium/);
  await assert.rejects(chromium.launch({args:['--remote-debugging-address=0.0.0.0']}), /Unsupported browser argument/);
  await assert.rejects(chromium.launch({args:['--remote-debugging-port=9339']}), /manages the debugging port/);
});

test('Selenium removes the Grid session if the debugger address is missing', {timeout:5000}, async t => {
  const { createServer } = await import('node:http');
  const { once } = await import('node:events');
  const requests = [];
  const server = createServer((request, response) => {
    requests.push([request.method, request.url]);
    request.resume();
    response.end(JSON.stringify({value:{sessionId:'test-session', capabilities:{}}}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const __testHookSeleniumRemoteURL = 'http://127.0.0.1:' + server.address().port + '/wd/hub';
  await assert.rejects(chromium.launch({__testHookSeleniumRemoteURL}), /Missing Selenium debugger address/);
  assert.deepEqual(requests, [['POST', '/wd/hub/session'], ['DELETE', '/wd/hub/session/test-session']]);
});

test('launch timeout reaps a driver stalled at browser.version', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-stuck-launch-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const driverPath = join(import.meta.dirname, '../fixtures/driver.js');
  const pidFile = join(dir, 'pid');
  await assert.rejects(chromium.launch({
    driverPath, executablePath:process.execPath, env:{MOCK_STALL_VERSION:pidFile}, timeout:2000,
  }), /Timeout 2000ms/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
});

test('a driver that stays alive after losing its pipe or browser cannot block the client', {
  skip:process.platform === 'win32', timeout:20000,
}, async () => {
  const launch = async () => {
    const driverPath = join(import.meta.dirname, '../fixtures/driver.js');
    const browser = await chromium.launch({driverPath, executablePath:process.execPath});
    return {browser, page:await browser.newPage()};
  };
  await Promise.all([
    (async () => {
      const {browser, page} = await launch();
      await page.click('.close-stdin');
      await new Promise(resolve => setTimeout(resolve, 200));
      await assert.rejects(page.title(), /EPIPE|closed|exited/i);
      await browser.close().catch(() => {});
    })(),
    (async () => {
      const {browser, page} = await launch();
      await assert.rejects(page.click('.browser-closed'), /Browser closed the debugging pipe \(signal 9\)/);
      await browser.close().catch(() => {});
      assert.equal(browser.isConnected(), false);
    })(),
  ]);
});

test('a driver stops with the process group of a killed test worker', {
  skip:process.platform === 'win32', timeout:20000,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-killed-worker-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const pidFile = join(dir, 'pid');
  // The runner starts each worker as a group leader and kills that group.
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    const { chromium } = await import(${JSON.stringify(new URL('../index.js', import.meta.url).href)});
    await chromium.launch({driverPath:${JSON.stringify(join(import.meta.dirname, '../fixtures/driver.js'))},
      executablePath:process.execPath, env:{MOCK_STALL_VERSION:${JSON.stringify(pidFile)}}});
  `], {detached:true, stdio:'ignore'});
  const exited = once(worker, 'exit');
  t.after(() => { try { process.kill(-worker.pid, 'SIGKILL'); } catch {} });
  while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8')) {
    t.signal.throwIfAborted();
    assert.equal(worker.exitCode ?? worker.signalCode, null, 'the worker stopped before its driver started');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const pid = Number(readFileSync(pidFile, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  process.kill(-worker.pid, 'SIGKILL');
  await exited;
  const alive = () => {
    try {
      process.kill(pid, 0);
      // A container's first process may leave killed orphans as zombies.
      return process.platform !== 'linux' || !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
    } catch { return false; }
  };
  for (const end = Date.now() + 2000; alive() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(alive(), false);
});

test('worker prelaunch reports the browser exit status on startup failure', {
  skip:!process.env.BLOOD_DRIVER || !existsSync('/bin/false'), timeout:10000,
}, async t => {
  const previous = process.env.TEST_WORKER_INDEX;
  t.after(() => {
    if (previous === undefined) delete process.env.TEST_WORKER_INDEX;
    else process.env.TEST_WORKER_INDEX = previous;
  });
  process.env.TEST_WORKER_INDEX = '0';
  await assert.rejects(chromium.launch({executablePath:'/bin/false'}), /Browser closed the debugging pipe \(exit code 1\)/);
});
