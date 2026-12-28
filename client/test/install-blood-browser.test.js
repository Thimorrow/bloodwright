import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { BLOOD_BROWSER_VERSION } from '../browser-types.js';
import { installBloodBrowser } from '../install-blood-browser.mjs';

test('Blood Browser installs only the pinned archive', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-install-'));
  t.after(() => rmSync(root, {recursive:true}));
  const platform = 'linux-x64';
  const urls = [];
  const get = async url => { urls.push(url); return new Response(gzipSync('#!/bin/sh\n')); };
  await assert.rejects(installBloodBrowser(root, {platform, get}), /Checksum mismatch[^]*Nothing was installed/);
  assert.deepEqual(readdirSync(root), []);
  assert.match(urls[0], new RegExp(`/v${BLOOD_BROWSER_VERSION}/blood-browser-linux-x64\\.gz$`));
  await assert.rejects(installBloodBrowser(root, {platform, get:async () => new Response('', {status:404})}), /HTTP 404/);
  await assert.rejects(installBloodBrowser(root, {platform:'win32-x64', get}), /unavailable for win32-x64/);
  // An existing install needs no network.
  const executable = join(root, 'blood-browser-' + BLOOD_BROWSER_VERSION, 'blood-browser');
  mkdirSync(join(executable, '..'));
  writeFileSync(executable, '');
  assert.equal(await installBloodBrowser(root, {platform, get:() => assert.fail('downloaded again')}), executable);
  assert.ok(existsSync(executable));
});

test('The shell and the client look for the same Blood Browser release', () => {
  const script = readFileSync(new URL('../../tools/engines.sh', import.meta.url), 'utf8');
  assert.deepEqual([...new Set(script.match(/blood-browser-\d[\d.]*(?=\/)/g))], ['blood-browser-' + BLOOD_BROWSER_VERSION]);
});
