import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' normalize resolves current matches and returns live locators', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<button>One</button><button data-testid="save">Two</button>');
    const buttons = page.locator('button');
    assert.equal(String(await buttons.normalize()), "getByRole('button', { name: 'One' })");
    const source = buttons.filter({hasText:'Two'}).describe('second');
    const result = await source.normalize();
    assert.equal(String(source), 'second');
    assert.equal(String(result), "getByTestId('save')");
    assert.equal(result.description(), null);
    assert.equal(result.page(), page);
    await page.setContent('<div data-testid="save">Replacement</div>');
    assert.equal(await result.textContent(), 'Replacement');
    await assert.rejects(buttons.normalize(), /No element matching button/);

    const strict = await browser.newPage({strictSelectors:true});
    await strict.setContent('<button>One</button><button>Two</button>');
    await assert.rejects(strict.locator('button').normalize(), /strict mode violation/);
    assert.equal(await (await strict.locator('button').last().normalize()).textContent(), 'Two');

    const visible = await browser.newPage({locateOnlyVisible:true});
    await visible.setContent('<button hidden>Hidden</button><button>Shown</button>');
    assert.equal(await (await visible.locator('button').normalize()).textContent(), 'Shown');
  });

  test(name + ' normalize preserves frame scope and replaces snapshot refs', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<button>Deep</button><iframe srcdoc="<button>Deep</button>"></iframe>');
    const nested = page.frameLocator('iframe').locator('button');
    const [{ref}] = await nested.ariaSnapshotJSON({mode:'ai'});
    const code = "locator('iframe').contentFrame().getByRole('button', { name: 'Deep' })";
    const frame = page.frames()[1];
    const byRef = page.getByRef(ref).describe('snapshot button');
    for (const source of [nested, frame.locator('button'), byRef]) {
      const normalized = await source.normalize();
      assert.equal(String(normalized), code);
      assert.equal(await normalized.evaluate(el => el.ownerDocument.defaultView !== top), true);
    }
    await nested.evaluate(el => el.remove());
    await assert.rejects(byRef.normalize(), /No element matching aria-ref=/);
    await page.ariaSnapshot({mode:'ai'});
    await assert.rejects(byRef.normalize(), /No element matching aria-ref=/);

    await page.setContent('<iframe srcdoc="<button>First</button>"></iframe><iframe srcdoc="<button>Second</button>"></iframe>');
    assert.equal(await (await nested.normalize()).textContent(), 'First');
    await assert.rejects(frame.locator('button').normalize(), /Frame was detached/);

    await page.setContent('<iframe src="data:text/html,<button>Deep</button>"></iframe>');
    const opaque = await nested.normalize();
    assert.equal(String(opaque), code);
    assert.equal(await opaque.textContent(), 'Deep');
  });
}
