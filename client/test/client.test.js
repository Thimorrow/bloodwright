import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium, firefox } from '../index.js';

const driverPath = fileURLToPath(new URL('../fixtures/driver.js', import.meta.url));

async function setup(t, error = '') {
  const dir = mkdtempSync(join(tmpdir(), 'blood-client-'));
  const log = join(dir, 'log');
  const browser = await launchWithEnv({ MOCK_LOG: log, MOCK_ERROR: error, BLOOD_DRIVER: 'unused' },
      { driverPath, executablePath: '/my browser' });
  t.after(async () => {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const requests = () => readFileSync(log, 'utf8').trim().split('\n').map(line => {
    const { method, context, page, selector, value } = JSON.parse(line);
    return [method, context, page, selector, value];
  });
  return { browser, dir, requests };
}

function launchWithEnv(env, options) {
  const original = process.env;
  try {
    process.env = { ...original, ...env };
    return chromium.launch(options);
  } finally {
    process.env = original;
  }
}

test('launch uses BLOOD_DRIVER and reports spawn errors', async () => {
  const browser = await launchWithEnv({ BLOOD_DRIVER: driverPath });
  await browser.close();
  await assert.rejects(chromium.launch({ driverPath: join(driverPath, 'missing') }), /ENOTDIR|ENOENT/);
});

test('page and locator calls send all six fields and convert string results', async t => {
  const { browser, dir, requests } = await setup(t);
  const page = await browser.newPage();
  const path = join(dir, 'a b.png');
  const response = await page.goto('https://example.org');
  assert.equal(response.url(), 'https://example.org/final');
  assert.equal(response.status(), 200);
  assert.equal(await response.request().response(), response);
  assert.equal(await page.urlAsync(), 'https://example.org/final');
  assert.equal(await page.title(), '/my browser');
  const field = page.locator('#field');
  await field.fill('a\nb');
  assert.equal(await field.inputValue(), 'input');
  await page.getByTestId('a"b\\c\n').click();
  assert.equal(await field.textContent(), 'text');
  await field.expectText('text');
  assert.equal(await field.count(), 3);
  assert.equal(await field.isVisible(), true);
  assert.equal(await page.isVisible('.hidden'), false);
  assert.deepEqual(await page.screenshot({ path }), Buffer.from([0, 128, 255]));
  assert.deepEqual(requests(), [
    ['newContext', '', '', '', ''],
    ['newPage', 'c1', '', '', ''],
    ['goto', 'c1', 'p1', '', 'https://example.org'],
    ['url', 'c1', 'p1', '', ''],
    ['title', 'c1', 'p1', '', ''],
    ['fill', 'c1', 'p1', '#field', 'a\nb'],
    ['inputValue', 'c1', 'p1', '#field', ''],
    ['click', 'c1', 'p1', '[data-testid="a\\22 b\\5c c\\a "]', ''],
    ['textContent', 'c1', 'p1', '#field', ''],
    ['expectText', 'c1', 'p1', '#field', 'text'],
    ['count', 'c1', 'p1', '#field', ''],
    ['isVisible', 'c1', 'p1', '#field', ''],
    ['isVisible', 'c1', 'p1', '.hidden', ''],
    ['screenshot', 'c1', 'p1', '', path],
  ]);
});

test('Firefox reports a lost evaluation context on the next poll as a navigation', async t => {
  const browser = await firefox.launch({ driverPath, executablePath: '/my firefox' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await assert.rejects(page.evaluate(() => new Promise(() => {})), /navigation.*Failed to find execution context/);
  assert.equal(await page.content(), '');
});

test('large requests and failures preserve invocation order', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  const html = 'ü\n"'.repeat(100_000);
  const [, , content] = await Promise.all([
    page.setContent(html),
    assert.rejects(page.click('.missing'), /click: mock error/),
    page.content(),
  ]);
  assert.equal(content, html);
});

test('owned pages close their context and shared pages close independently', async t => {
  const { browser, requests } = await setup(t);
  const [owned, context] = await Promise.all([browser.newPage(), browser.newContext()]);
  const [first, second] = await Promise.all([context.newPage(), context.newPage()]);
  assert.deepEqual(browser.contexts(), [owned.context(), context]);
  assert.deepEqual(context.pages(), [first, second]);
  await assert.rejects(owned.context().newPage(), /newContext/);
  await Promise.all([owned.close(), owned.close(), first.close()]);
  assert.ok(owned.context().isClosed());
  assert.ok(first.isClosed());
  assert.deepEqual(context.pages(), [second]);
  assert.deepEqual(browser.contexts(), [context]);
  await Promise.all([context.close(), context.close(), second.close()]);
  assert.ok(second.isClosed());
  await assert.rejects(second.title(), /closed/);
  await assert.rejects(context.newPage(), /closed/);
  await Promise.all([browser.close(), browser.close()]);
  assert.ok(browser.isClosed());
  assert.deepEqual(requests(), [
    ['newContext', '', '', '', ''],
    ['newPage', 'c1', '', '', ''],
    ['newContext', '', '', '', ''],
    ['newPage', 'c2', '', '', ''],
    ['newPage', 'c2', '', '', ''],
    ['closeContext', 'c1', '', '', ''],
    ['closePage', 'c2', 'p2', '', ''],
    ['closeContext', 'c2', '', '', ''],
    ['closeBrowser', '', '', '', ''],
  ]);
});

test('failed page creation releases its owned context', async t => {
  const { browser, requests } = await setup(t, 'newPage');
  await assert.rejects(browser.newPage(), /newPage: mock error/);
  assert.deepEqual(browser.contexts(), []);
  assert.deepEqual(requests().at(-1), ['closeContext', 'c1', '', '', '']);
});

test('failed shutdown still stops the driver and closes all pages', async t => {
  const { browser } = await setup(t, 'closeBrowser');
  const page = await browser.newPage();
  await assert.rejects(browser.close(), /closeBrowser: mock error/);
  assert.ok(page.isClosed());
  assert.ok(page.context().isClosed());
  assert.equal(browser.isConnected(), false);
});

for (const selector of ['.exit', '.bad-id', '.bad-json']) {
  test(`driver failure rejects current and queued requests (${selector})`, async t => {
    const { browser } = await setup(t);
    const page = await browser.newPage();
    await Promise.all([assert.rejects(page.click(selector), /Blood driver/), assert.rejects(page.content())]);
    await browser.close();
    assert.ok(page.isClosed());
  });
}

test('closing stdout between requests disconnects the browser', async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await page.click('.end-output');
  for (let i = 0; i < 100 && browser.isConnected(); ++i)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(browser.isClosed());
  assert.ok(page.isClosed());
});

test('shutdown stops a driver with an unanswered request', { timeout: 10000 }, async t => {
  const { browser } = await setup(t);
  const page = await browser.newPage();
  await Promise.all([
    assert.rejects(page.click('.hang'), /shutdown timed out/),
    assert.rejects(browser.close(), /shutdown timed out/),
  ]);
  assert.ok(browser.isClosed());
});
