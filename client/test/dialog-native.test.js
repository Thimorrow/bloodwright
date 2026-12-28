import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' answers a dialog while the click which opened it is waiting', {
    skip:!process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<button onclick="window.answers = [prompt('one'), prompt('two')]">Ask</button>`);

    const late = async dialog => { await delay(100); await dialog.accept(dialog.message() + '!'); };
    page.on('dialog', late);
    await page.click('button');
    assert.deepEqual(await page.evaluate(() => window.answers), ['one!', 'two!']);
    page.off('dialog', late);

    // The deadline ends the click. The dialog and the page stay usable.
    await page.setContent('<title>open</title><button onclick="alert(1)">Alert</button>');
    const opened = page.waitForEvent('dialog');
    await assert.rejects(page.click('button', {timeout:500}), /Timeout 500ms exceeded/);
    await (await opened).dismiss();
    assert.equal(await page.title(), 'open');

    // A second page has its own dialog at the same time.
    const other = await browser.newPage();
    for (const target of [page, other]) await target.setContent('<title>both</title>');
    const dialogs = [];
    for (const target of [page, other]) {
      const event = target.waitForEvent('dialog');
      await target.evaluate(() => { setTimeout(() => alert(document.title), 0); });
      dialogs.push(await event);
      await delay(20);
    }
    for (const dialog of dialogs) await dialog.accept();
    for (const target of [page, other]) assert.equal(await target.title(), 'both');
  });
}
