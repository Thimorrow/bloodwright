import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

process.env.BLOOD_UPSTREAM_REFERENCE = '1';
process.env.BLOOD_UPSTREAM_URL = 'http://127.0.0.1';
const { chromium } = await import('../index.js');

test('launch defaults pass through validation for ordinary and persistent browsers', async t => {
  const defaults = chromium._playwright._defaultLaunchOptions;
  t.after(() => { delete defaults.args; });
  defaults.args = ['--no-sandbox'];
  await assert.rejects(chromium.launch(), /Unsupported browser argument/);
  await assert.rejects(chromium.launchPersistentContext(''), /Unsupported browser argument/);
  await assert.rejects(chromium.launch({args:['--disable-web-security']}), /Unsupported browser argument --disable-web-security/);
  assert.deepEqual(defaults.args, ['--no-sandbox']);
});

test('headed launch checks the requested Linux display before starting the driver', {
  skip:process.platform !== 'linux',
}, async () => {
  await assert.rejects(chromium.launch({headless:false, env:{}}), /XServer.*xvfb-run/);
  await assert.rejects(chromium.launch({headless:false, env:{DISPLAY:':1'}}), /Headed mode is not supported/);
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
