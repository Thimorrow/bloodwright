import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { driverEnvironment, startEarly, stopEarly, takeEarly } from '../early-driver.js';

const options = {skip:process.platform === 'win32', timeout:10000};

function fakeDriver(t) {
  const dir = mkdtempSync(join(tmpdir(), 'early-driver-')), driver = join(dir, 'driver'), names = Object.keys(process.env);
  // More output than a pipe holds.
  writeFileSync(driver, '#!/bin/sh\nhead -c 1000000 /dev/zero\ncat >/dev/null\n', {mode:0o755});
  const previous = {...process.env};
  for (const name of ['BLOOD_INLINE_PROJECT', 'BLOOD_TEST_PROJECT', 'BLOOD_UPSTREAM_REFERENCE', 'PW_TEST_CONNECT_WS_ENDPOINT', 'SELENIUM_REMOTE_URL']) delete process.env[name];
  Object.assign(process.env, {BLOOD_DRIVER:driver, CHROMIUM:driver});
  t.after(() => {
    for (const name of new Set([...names, 'BLOOD_DRIVER', 'CHROMIUM'])) if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
    rmSync(dir, {recursive:true});
  });
  return driver;
}

test('an unused early driver ends although nobody read its output', options, async t => {
  fakeDriver(t);
  startEarly();
  await stopEarly();
});

test('an early driver serves a browser found through PATH', options, async t => {
  const driver = fakeDriver(t);
  process.env.PATH = dirname(driver) + ':' + process.env.PATH;
  process.env.CHROMIUM = basename(driver);
  startEarly();
  const child = takeEarly(driver, {...driverEnvironment('chromium'), CHROMIUM:driver});
  assert.ok(child);
  child.stdout.resume();
  const ended = new Promise(resolve => child.once('exit', resolve));
  child.stdin.end();
  await ended;
});
