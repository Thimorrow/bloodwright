import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workspace } from './installation/workspace.mjs';
import { reference } from './installation/packages.mjs';

async function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'blood-installation-'));
  t.after(() => rmSync(root, {force:true, recursive:true}));
  const active = await workspace(root);
  t.after(() => active.close());
  return active;
}

test('offline installs resolve to local Bloodwright binaries and stay in their own workspace', async t => {
  const first = await temporary(t);
  const second = await temporary(t);
  await first.exec('npm i playwright');
  for (const name of ['playwright', 'playwright-core']) first.assertLocalPackage(name);
  for (const [file, source] of [['playwright/runner','runner/runner'], ['playwright-core/form-test','form-test'],
    ['playwright-core/api','api/api'], ['playwright-core/client/index.js','client/index.js']])
    assert.deepEqual(readFileSync(join(first.cwd, 'node_modules', file)), readFileSync(source));
  assert.equal(existsSync(join(second.cwd, 'node_modules')), false);
  await assert.rejects(second.exec('npx playwright --version'), /ENOENT/);
  await assert.rejects(first.exec('npm install -g playwright'), /Unsupported local package/);
  await assert.rejects(first.exec('npm i unsupported'), /Unsupported local package/);
  await assert.rejects(first.exec('node --eval "process.exit(0)"'), /Unsupported installation command/);
  await assert.rejects(first.exec('npm i playwright', {cwd:'/'}), /Outside installation workspace/);
  await assert.rejects(first.exec('npx playwright install', {env:{PLAYWRIGHT_BROWSERS_PATH:'/'}}), /Outside installation workspace/);
  assert.equal(existsSync(first.browsers), false);
});

test('the installed native runner fails the unchanged negative assertion at its source location', async t => {
  const {exec, cwd} = await temporary(t);
  assert.deepEqual(readFileSync(join(cwd, 'failing.spec.js')),
    readFileSync(join(reference, 'tests/installation/fixture-scripts/failing.spec.js')));
  await exec('npm i @playwright/test');
  await exec('npx playwright install chromium --only-shell');
  const output = await exec('npx playwright test -c . failing.spec.js', {env:{DEBUG:'pw:api'}, expectToExitWithError:true});
  assert.match(output, /Expect "toHaveText" started/);
  assert.match(output, /failing\.spec\.js:5:38/);
  assert.match(output, /Expected:\s+"hello"/);
  assert.match(output, /Received:\s+"world"/);
  assert.match(output, /0 passed, 1 failed/);
});

test('matcher debug output excludes values and custom messages', async t => {
  const { expect } = await import('../client/expect.js');
  const log = t.mock.method(console, 'error', () => {});
  const previous = process.env.DEBUG;
  try {
    process.env.DEBUG = 'pw:install';
    expect('private value').toBe('private value');
    process.env.DEBUG = 'pw:install,pw:api';
    expect('private value', 'private message').toBe('private value');
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [['pw:api => Expect "toBe" started']]);
  } finally {
    if (previous === undefined) delete process.env.DEBUG;
    else process.env.DEBUG = previous;
  }
});

test('a failed host probe cannot mark a browser as validated', async t => {
  const { validateHost, directory } = await import('./installation/browsers.mjs');
  const { mkdirSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'blood-host-check-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const browsers = join(root, 'browsers');
  mkdirSync(join(browsers, directory('firefox')), {recursive:true});
  for (const [key, value] of Object.entries({BLOOD_INSTALL_WORKSPACE:root,
    PLAYWRIGHT_BROWSERS_PATH:browsers, PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS:'0'})) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const marker = join(browsers, directory('firefox'), 'DEPENDENCIES_VALIDATED');
  await assert.rejects(validateHost('firefox', async () => { throw Error('missing library'); }), /missing library/);
  assert.equal(existsSync(marker), false);
  let probes = 0;
  await validateHost('firefox', async () => { ++probes; });
  await validateHost('firefox', async () => { ++probes; });
  assert.equal(probes, 1);
  assert.equal(existsSync(marker), true);
});
