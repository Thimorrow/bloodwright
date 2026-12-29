import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from '../index.js';

test('Chromium click receipts preserve delivery checks when missing or stale', {
  skip: !process.env.CHROMIUM, timeout:30000,
}, async t => {
  const prior = process.env.BLOOD_CLICK_ACK;
  process.env.BLOOD_CLICK_ACK = '1';
  t.after(() => {
    if (prior === undefined) delete process.env.BLOOD_CLICK_ACK;
    else process.env.BLOOD_CLICK_ACK = prior;
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto('data:text/html,' + encodeURIComponent(`
    <button>go</button><output></output>
    <script>
      window.__bwClickReceipt = 'application';
      const out = document.querySelector('output');
      document.addEventListener('click', e => {
        if (e.isTrusted) out.textContent += e.target.tagName + ',';
      });
    </script>`));
  await page.click('button');
  assert.equal(await page.evaluate(() => window.__bwClickReceipt), 'application');
  await page.evaluate(() => {
    const key = Object.getOwnPropertyNames(window).find(k => /^__bwClick_[0-9a-f]{32}$/.test(k));
    if (!key) throw Error('missing click binding');
    const notify = window[key];
    window[key] = () => notify('stale');
    const first = document.querySelector('button');
    first.onmouseenter = () => {};
    first.addEventListener('mousemove', () => {
      notify('stale');
      const replacement = first.cloneNode(true);
      replacement.style.marginLeft = '210px';
      first.replaceWith(replacement);
    }, {once:true});
  });
  await page.mouse.move(400, 200);
  await page.click('button', {timeout:3000});
  await page.dblclick('button');
  assert.equal(await page.textContent('output'), 'BUTTON,BUTTON,BUTTON,BUTTON,');
  await page.evaluate(() => {
    const key = Object.getOwnPropertyNames(window).find(k => /^__bwClick_[0-9a-f]{32}$/.test(k));
    delete window[key];
  });
  await page.click('button');
  assert.equal(await page.textContent('output'), 'BUTTON,BUTTON,BUTTON,BUTTON,BUTTON,');
});
