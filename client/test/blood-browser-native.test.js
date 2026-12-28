import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { blood } from '../index.js';

test('Blood Browser never falls back to Chromium', async () => {
  assert.equal(blood.name(), 'blood');
  const missing = resolve('nonexistent-blood-browser');
  await assert.rejects(blood.launch({executablePath:missing}), /spawn ENOENT/);
  await assert.rejects(blood.launch({env:{BLOOD_BROWSER:missing}}), /Cannot launch Blood Browser/);
  await assert.rejects(blood.launch({headless:false}), /headless/i);
});

test('Blood Browser runs actions and isolates contexts over the private pipe', {
  skip: !process.env.BLOOD_BROWSER && !existsSync(blood.executablePath()), timeout: 20000,
}, async () => {
  const browser = await blood.launch({env:{CHROMIUM:resolve('unused-chromium')}});
  try {
    assert.equal(browser.browserType(), blood);
    const first = await browser.newContext();
    const second = await browser.newContext();
    const url = 'https://example.test/';
    await first.addCookies([{url, name:'session', value:'first'}]);
    assert.equal((await first.cookies(url))[0].value, 'first');
    assert.deepEqual(await second.cookies(url), []);
    await first.close();
    const page = await second.newPage();
    await page.setContent('<button onclick="this.textContent=42">Go</button>');
    await page.getByRole('button', {name:'Go'}).click({timeout:3000});
    assert.equal(await page.locator('button').innerText(), '42');
    assert.equal((await page.screenshot()).subarray(1, 4).toString(), 'PNG');
  } finally {
    await browser.close();
  }
  assert.equal(browser.isConnected(), false);
});
