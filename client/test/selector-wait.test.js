import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';
import { waitForSelector } from '../selector-wait.js';

test('a selector wait disposes every rejected candidate and transfers only a visible match', async () => {
  const disposed = [];
  let i = 0;
  const page = {
    locator: selector => selector,
    async $() {
      const index = i++;
      return { index, dispose: async () => disposed.push(index) };
    },
    _selectorVisible: async handle => handle.index === 1,
  };
  const handle = await waitForSelector(page, page, 'div', {timeout: 1000});
  assert.equal(handle.index, 1);
  assert.deepEqual(disposed, [0]);
  await handle.dispose();
  assert.deepEqual(disposed, [0, 1]);
});

test('aborting during selection releases the result even with no timeout', async () => {
  const controller = new AbortController();
  let releases = 0;
  const page = {
    locator: selector => selector,
    isClosed: () => false,
    async $() {
      controller.abort();
      return { dispose() { releases++; } };
    },
  };
  await assert.rejects(waitForSelector(page, page, 'input', {
    state:'attached', timeout:0, signal:controller.signal,
  }), {name:'AbortError'});
  assert.equal(releases, 1);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' selector wait validation, diagnostics, cancellation and scoped handles',
    {skip: !process.env[name.toUpperCase()], timeout: 30000}, async () => {
      const browser = await engines[name].launch();
      try {
        const page = await browser.newPage();
        await page.setContent('<main><span hidden>first</span><span>second</span></main>');
        for (const state of [false, true, 'unknown'])
          await assert.rejects(page.waitForSelector('span', {state}), /state: expected one of/);
        for (const option of ['waitFor','visibility'])
          await assert.rejects(page.waitForSelector('main', {[option]:'attached'}), /did you mean options.state/);
        const main = await page.waitForSelector('main', {waitFor:'visible'});
        await assert.rejects(page.locator('span').waitFor(), /strict mode violation: locator\('span'\) resolved to 2 elements/);
        const literal = 'quoted "value" >> internal:control=enter-frame';
        await main.evaluate((node, value) => node.dataset.testid = value, literal);
        await page.getByTestId(literal).waitFor();
        assert.equal(await main.waitForSelector('span', {state:'hidden'}), null);
        const hidden = page.locator('span').first().describe('first result');
        await assert.rejects(hidden.waitFor({timeout:150}), error => {
          assert.ok(error instanceof engines.errors.TimeoutError);
          assert.match(error.message, /waiting for first result to be visible/);
          assert.match(error.message, /locator resolved to hidden <span/);
          return true;
        });
        const controller = new AbortController();
        const blocked = hidden.waitFor({timeout:0, signal:controller.signal});
        controller.abort('stop');
        await assert.rejects(blocked, {name:'AbortError', cause:'stop'});
        const pending = assert.rejects(main.waitForSelector('strong'), /Element is not attached/);
        await main.evaluate(node => node.remove());
        await pending;
        await main.dispose();
      } finally { await browser.close(); }
    });

  test(name + ' nested frame search, unique snapshot refs and zero-sized layout boxes',
    {skip: !process.env[name.toUpperCase()], timeout:30000}, async () => {
      const browser = await engines[name].launch();
      try {
        const page = await browser.newPage();
        await page.setContent(`<button>top</button><div style="width:35px;height:0"></div>
          <iframe srcdoc="<iframe srcdoc='<button>inner</button>'></iframe>"></iframe>`);
        await page.frameLocator('iframe').frameLocator('iframe').locator('button').waitFor();
        await page._refreshDocument();
        const subtree = page.frames()[1].frameLocator();
        assert.equal(await subtree.locator('button').innerText(), 'inner');
        await assert.rejects(page.frameLocator().locator('button').count(), /multiple frames/);
        await assert.rejects(page.frameLocator().owner().count(), /cannot be empty after frameLocator/);
        await assert.rejects(subtree.locator('missing').evaluate(el => el.id, undefined, {timeout: 80}),
          error => error instanceof engines.errors.TimeoutError && error.message.includes("waiting for frameLocator().locator('missing')"));
        const snapshot = await page.ariaSnapshot({mode:'ai'});
        const ref = snapshot.match(/button "inner" \[ref=(f\d+e\d+)\]/)?.[1];
        assert.ok(ref);
        assert.equal(await page.frameLocator().locator('aria-ref=' + ref).count(), 1);
        assert.equal((await page.locator('div').boundingBox()).height, 0);
        await page.evaluate(() => { delete window.Node; window.Map = 1; });
        assert.equal(await page.locator('button').count(), 1);
      } finally { await browser.close(); }
    });
}
