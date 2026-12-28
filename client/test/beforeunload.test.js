import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' repeated beforeunload dismissals keep the page usable until accepted', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<title>open</title><button>Go</button><script>window.onbeforeunload=()=>"Leave?"</script>');
    await page.click('button');
    const tryClose = async () => {
      const [dialog] = await Promise.all([
        page.waitForEvent('dialog', {timeout:3000}),
        page.close({runBeforeUnload:true}),
      ]);
      assert.equal(dialog.type(), 'beforeunload');
      return dialog;
    };
    for (let i = 0; i < 5; ++i) await (await tryClose()).dismiss();
    assert.equal(await page.title(), 'open');
    const dialog = await tryClose();
    await Promise.all([page.waitForEvent('close', {timeout:3000}), dialog.accept()]);
    assert.ok(page.isClosed());
    assert.deepEqual(context.pages(), []);

    const owned = await browser.newPage();
    await owned.close({runBeforeUnload:true});
    assert.ok(owned.isClosed());
    assert.deepEqual(browser.contexts(), [context]);
  });
}

test('chromium context teardown with a pending beforeunload keeps the browser usable', {
  skip:!process.env.CHROMIUM, timeout:15000,
}, async t => {
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.setContent('<button>Go</button><script>window.onbeforeunload=()=>"Leave?"</script>');
  await page.click('button');
  const [dialog] = await Promise.all([
    page.waitForEvent('dialog'),
    page.close({runBeforeUnload:true}),
  ]);
  assert.equal(dialog.type(), 'beforeunload');
  await context.close();
  assert.ok(page.isClosed());
  assert.equal(await (await browser.newPage()).evaluate(() => document.readyState), 'complete');
});
