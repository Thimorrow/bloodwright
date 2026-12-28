import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';
import { selectors, withSelectorScope, customEngines } from '../locators.js';

test('registration keeps built-ins and test scopes isolated', () => withSelectorScope(async () => {
  await assert.rejects(selectors.register('css', '{}'), /predefined/);
  await selectors.register('custom', '{ queryAll() { return [] } }');
  await assert.rejects(selectors.register('custom', '{}'), /already registered/);
  assert.equal(customEngines().length, 1);
  withSelectorScope(() => assert.deepEqual(customEngines(), []));
}));

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' page.$ isolates content scripts and adopts the original node', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, () => withSelectorScope(async () => {
    await selectors.register('isolated', () => ({
      queryAll(root, tag) {
        if (window.pageOnly) return [];
        return [...root.querySelectorAll(tag)].reverse();
      }
    }), {contentScript:true});
    await selectors.register('mainOnly', () => ({ queryAll: root => [root.body] }));
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<main><i></i><i></i></main>');
      await page.evaluate(() => { window.pageOnly = document.querySelectorAll('i')[1]; });
      const node = await page.$('css=main >> isolated=i');
      assert.equal(await node.evaluate(el => el === window.pageOnly), true);
      await node.dispose();
      assert.equal(await page.$('isolated=b'), null);
      await assert.rejects(page.$('isolated=i', {strict:true}), /strict mode violation/);
      assert.equal(await page.$('mainOnly=x >> isolated=i'), null);
      assert.equal(await page.$$eval('isolated=i', nodes => nodes.length), 0);
    } finally { await browser.close(); }
  }));

  test(name + ' strict queries, scoped frame waits and selector engines', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, () => withSelectorScope(async () => {
    await selectors.register('byTag', '{ queryAll(root, tag) { return root.getElementsByTagName(tag) } }');
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<main><i>A</i><i>B</i></main><iframe srcdoc="<button>outside</button>"></iframe>');
      await assert.rejects(page.$(null), /selector: expected string, got object/);
      await assert.rejects(page.$('byTag=i', {strict:true}), /strict mode violation/);
      assert.equal(await page.$('.missing', {strict:true}), null);
      const main = await page.$('main', {strict:true});
      const nested = 'iframe >> internal:control=enter-frame >> button';
      assert.equal(await main.$(nested), null);
      await assert.rejects(main.waitForSelector('i', {state:'attached', strict:true}), /strict mode violation/);
      await assert.rejects(main.waitForSelector('nosuch', {timeout:25}), /Timeout 25ms/);
      const waiting = main.waitForSelector(nested);
      await main.evaluate(root => {
        const frame = document.createElement('iframe');
        frame.srcdoc = '<button>inside</button>';
        root.appendChild(frame);
      });
      const button = await waiting;
      assert.equal(await button.innerText(), 'inside');
      await button.dispose();
      await main.evaluate(root => { root.querySelector('iframe').hidden = true; });
      assert.equal(await main.waitForSelector(nested, {state:'hidden', timeout:500}), null);
      await main.evaluate(root => { root.querySelector('iframe').hidden = false; });
      await assert.rejects(page.frameLocator().locator('button').count(), /matched elements in multiple frames/);
      assert.equal(await main.$$eval('internal:control=any-frame >> button', nodes => nodes.length), 1);
      await main.evaluate(root => root.querySelector('iframe').remove());
      assert.equal(await main.waitForSelector(nested, {state:'detached'}), null);
      await main.dispose();
      await assert.rejects(page.locator('missing >> internal:control=enter-frame').count(), /cannot end/);
      await assert.rejects(page.locator('internal:control=enter-frame >> div').count(), /cannot start/);
      await assert.rejects(page.locator('missing >> internal:control=enter-frame >> internal:control=any-frame >> i').count(), /first selector token/);
      await assert.rejects(page.locator('*css=iframe >> internal:control=enter-frame >> button').count(), /Can not capture/);
      const target = page.locator(nested + ':has-text("new")');
      const ready = Promise.all([target.waitFor({timeout:3000}), target.innerText()]);
      await page.waitForTimeout(150);
      await page.evaluate(() => { document.querySelector('iframe').srcdoc = '<button>new</button>'; });
      assert.deepEqual(await ready, [undefined, 'new']);
      await page.setContent('<button data-qa="One"></button><button data-qa="Two"></button>');
      const snapshot = await page.ariaSnapshot({mode:'ai'});
      const buttonRef = page.getByRef(snapshot.match(/ref=(e\d+)/)[1]);
      selectors.setTestIdAttribute('data-qa');
      assert.equal(await buttonRef.count(), 1);
      await assert.rejects(page.locator('byTag=button').hover(), /aka getByTestId\('One'\)/);
      selectors.setTestIdAttribute('data-testid');
      await assert.rejects(page.locator('button').hover(), error =>
        /strict mode violation/.test(error.message) && !error.message.includes("getByTestId('One')"));
    } finally { await browser.close(); }
  }));
}
