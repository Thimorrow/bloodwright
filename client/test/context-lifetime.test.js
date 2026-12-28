import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { chromium } from '../index.js';

test('launch-server reports a missing config without an unhandled rejection', () => {
  const cli = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--unhandled-rejections=warn', cli,
    'launch-server', '--browser', 'chromium', '--config', cli + '.missing.json'],
    {encoding:'utf8', timeout:5000});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT.*main\.js\.missing\.json/);
  assert.doesNotMatch(result.stderr, /UnhandledPromiseRejectionWarning/);
  assert.equal(result.stdout, '');
});

test('closing a page releases the driver entry without losing the context', {
  skip:!process.env.CHROMIUM, timeout:15000,
}, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  assert.deepEqual([...browser._driver.contexts.values()], [context]);
  assert.equal(await page.evaluate(123), 123);
  assert.equal(await page.evaluate(false), false);
  await page.evaluate(() => { window.JSON = null; });
  assert.deepEqual(await page.evaluate(() => ({ value:1 })), {value:1});
  await page.close();
  assert.equal(browser._driver.pages.size, 0);
  assert.equal(browser._driver.contexts.size, 1);
  await context.close();
  assert.equal(browser._driver.contexts.size, 0);
});
