import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';

test('reject invalid slowMo before starting a browser', async () => {
  for (const slowMo of [-1, Infinity, NaN, '40', 2 ** 31])
    await assert.rejects(engines.chromium.launch({slowMo}), /slowMo/);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' delays actions once, outside the browser queue', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch({slowMo:80});
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<button onclick="this.textContent=42">Go</button><input type=checkbox>');
    const driver = browser._driver;
    const original = driver._doSlowMo.bind(driver);
    const calls = [];
    driver._doSlowMo = async target => {
      calls.push(target);
      // The action has been delivered. Even the same page can still answer
      // while this dispatch is awaiting its configured delay.
      assert.equal(await page.locator('button').textContent(), '42');
      await original(target);
    };
    const start = performance.now();
    await page.locator('button').dblclick();
    assert.ok(performance.now() - start >= 75);
    assert.equal(calls.length, 1);
    await page.locator('input').setChecked(true);
    assert.equal(calls.length, 2);
    assert.ok(await page.isChecked('input'));
    await page.evaluate(() => document.title);
    assert.equal(calls.length, 2);
    await page.mouse.move(10, 10);
    await page.keyboard.press('Tab');
    assert.equal(calls.length, 4);
    await assert.rejects(page.click('button, input', {strict:true}), /strict mode violation/);
    assert.equal(calls.length, 5);
  });
}
