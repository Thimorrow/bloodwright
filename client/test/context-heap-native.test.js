import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { queryObjects } from 'node:v8';
import { chromium } from '../index.js';

// Playwright LE-009 includes five implementation-specific prototype objects
// in its expected count. Measure the live object delta on our own classes.
// Use an isolated test file so other browser fixtures cannot change the count.
test('closed contexts and pages leave no additional JS instances in a live browser', {
  skip:!process.env.CHROMIUM, timeout:30000,
}, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const control = await browser.newContext();
  const page = await control.newPage();
  const counts = () => [browser, control, page].map(obj => queryObjects(obj.constructor, {format:'count'}));
  const baseline = counts();
  assert.ok(baseline.every(count => count > 0));
  async function cycle() {
    const context = await browser.newContext();
    const temporary = await context.newPage();
    await temporary.setContent('<title>temporary</title>');
    assert.equal(await temporary.title(), 'temporary');
    await context.close();
  }
  for (let i = 0; i < 6; ++i) await cycle();
  await setImmediate();
  assert.deepEqual(counts(), baseline);
  assert.deepEqual(browser.contexts(), [control]);
  assert.deepEqual(control.pages(), [page]);
  assert.equal(await page.evaluate(() => 6 * 7), 42);
});
