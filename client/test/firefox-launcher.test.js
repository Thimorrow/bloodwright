import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { browserExecutablePath, Driver } from '../driver.js';
import { chromium, firefox } from '../index.js';

const driverPath = join(import.meta.dirname, '../../form-test');

test('firefoxUserPrefs applies proxy prefs and fails with NS_ERROR_PROXY_CONNECTION_REFUSED', async () => {
  const browser = await firefox.launch({
    driverPath,
    firefoxUserPrefs: {
      'network.proxy.type': 1,
      'network.proxy.ssl': '127.0.0.1',
      'network.proxy.ssl_port': 3333,
    },
  });
  try {
    const page = await browser.newPage();
    const error = await page.goto('https://example.com').catch(e => e);
    assert.ok(error instanceof Error);
    assert.match(error.message, /NS_ERROR_PROXY_CONNECTION_REFUSED/);
  } finally {
    await browser.close();
  }
});

test('firefoxUserPrefs preserves rounded viewport size with fractional layout.css.devPixelsPerPx', async () => {
  const browser = await firefox.launch({
    driverPath,
    firefoxUserPrefs: {
      'layout.css.devPixelsPerPx': '1.1',
    },
  });
  try {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 400, height: 800 });
    const size = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    assert.deepEqual(size, [400, 800]);
  } finally {
    await browser.close();
  }
});

test('firefoxUserPrefs sanitizes string values and rejects unsafe names and types', async () => {
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'bad", true); evil(); //': true } }),
    /Invalid Firefox user preference name/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'pref.with.space ': 1 } }),
    /Invalid Firefox user preference name/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'a.float': 1.5 } }),
    /32-bit signed integer/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'a.big': 2147483648 } }),
    /32-bit signed integer/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'a.null': null } }),
    /string, boolean, or integer/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'a.nul': 'x\0y' } }),
    /Invalid character/,
  );
  await assert.rejects(
    firefox.launch({ driverPath, firefoxUserPrefs: { 'a.sep': 'x\u2028y' } }),
    /Invalid character/,
  );
  await assert.rejects(
    chromium.launch({ driverPath, firefoxUserPrefs: { 'network.proxy.type': 1 } }),
    /only supported in Firefox/,
  );

  // A string value containing user_pref syntax must be JSON-escaped, not interpreted.
  const browser = await firefox.launch({
    driverPath,
    firefoxUserPrefs: {
      'blood.test.payload': '1"); user_pref("network.proxy.type", 0); //\nline2',
      'network.proxy.type': 1,
      'network.proxy.ssl': '127.0.0.1',
      'network.proxy.ssl_port': 3333,
    },
  });
  try {
    const page = await browser.newPage();
    const error = await page.goto('https://example.com').catch(e => e);
    assert.ok(error instanceof Error);
    assert.match(error.message, /NS_ERROR_PROXY_CONNECTION_REFUSED/);
  } finally {
    await browser.close();
  }
});

test('blood driver rejects malformed or unsafe BLOOD_FIREFOX_PREFS directly', () => {
  const firefoxBin = browserExecutablePath('firefox');
  assert.ok(firefoxBin, 'Expected Firefox executable for synthetic test');
  for (const raw of [
    '{not-json',
    '{"a":1}{"b":2}',
    '["not","an","object"]',
    '{"bad name":1}',
    '{"a.float":1.25}',
    '{"a.null":null}',
  ]) {
    const result = spawnSync(driverPath, [], {
      env: {
        ...process.env,
        BLOOD_DRIVER_MODE: '1',
        BLOOD_ENGINE: 'firefox',
        FIREFOX: firefoxBin,
        BLOOD_FIREFOX_PREFS: raw,
      },
      input: JSON.stringify({ id: '1', method: 'browser.version', context: '', page: '', selector: '', value: '' }) + '\n',
      encoding: 'utf8',
      timeout: 10000,
    });
    const out = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, `expected non-zero exit for ${raw}, got: ${out}`);
    assert.match(out, /IoError|BLOOD_FIREFOX_PREFS|Invalid Firefox user preference/, `expected rejection for ${raw}, got: ${out}`);
  }
});

test('Driver forwards BLOOD_FIREFOX_PREFS and PLAYWRIGHT_FIREFOX_POLICIES_JSON and strips ambient prefs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-ff-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'env.json');
  const mock = join(dir, 'driver.mjs');
  writeFileSync(mock, `#!/usr/bin/env node
    import { writeFileSync } from 'node:fs';
    writeFileSync(${JSON.stringify(log)}, JSON.stringify({
      BLOOD_FIREFOX_PREFS: process.env.BLOOD_FIREFOX_PREFS ?? null,
      PLAYWRIGHT_FIREFOX_POLICIES_JSON: process.env.PLAYWRIGHT_FIREFOX_POLICIES_JSON ?? null,
    }));
    await import(${JSON.stringify(new URL('../fixtures/driver.js', import.meta.url).href)});
  `, { mode: 0o700 });

  const prevPrefs = process.env.BLOOD_FIREFOX_PREFS;
  const prevPolicies = process.env.PLAYWRIGHT_FIREFOX_POLICIES_JSON;
  process.env.BLOOD_FIREFOX_PREFS = '{"ambient":true}';
  process.env.PLAYWRIGHT_FIREFOX_POLICIES_JSON = '/ambient/policies.json';
  try {
    const driver = new Driver({
      driverPath: mock,
      engine: 'firefox',
      firefoxUserPrefs: { 'layout.css.devPixelsPerPx': '1.1' },
      env: { PLAYWRIGHT_FIREFOX_POLICIES_JSON: '/custom/policies.json' },
    }, () => {});
    await driver.ready();
    await driver.close();
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
      BLOOD_FIREFOX_PREFS: '{"layout.css.devPixelsPerPx":"1.1"}',
      PLAYWRIGHT_FIREFOX_POLICIES_JSON: '/custom/policies.json',
    });

    const cleared = new Driver({
      driverPath: mock,
      engine: 'firefox',
      env: { PLAYWRIGHT_FIREFOX_POLICIES_JSON: undefined },
    }, () => {});
    await cleared.ready();
    await cleared.close();
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), {
      BLOOD_FIREFOX_PREFS: null,
      PLAYWRIGHT_FIREFOX_POLICIES_JSON: null,
    });
  } finally {
    if (prevPrefs === undefined) delete process.env.BLOOD_FIREFOX_PREFS;
    else process.env.BLOOD_FIREFOX_PREFS = prevPrefs;
    if (prevPolicies === undefined) delete process.env.PLAYWRIGHT_FIREFOX_POLICIES_JSON;
    else process.env.PLAYWRIGHT_FIREFOX_POLICIES_JSON = prevPolicies;
  }
});
