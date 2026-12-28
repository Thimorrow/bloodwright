import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import * as engines from '../index.js';
import { expect } from '../expect.js';
import { runWithTestContext } from '../test.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' browser assertions retain observations, run handlers and compare real PNGs', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setViewportSize({width:120, height:90});
    await page.setContent('<button>Close</button><h1>Part 1/2</h1>');
    const button = page.locator('button');
    let handled = 0;
    await page.addLocatorHandler(button, async locator => {
      assert.equal(locator, button);
      await expect(locator).toBeVisible();
      await locator.evaluate(e => e.remove());
      handled++;
    }, {times:1});
    await expect(page).toMatchAriaSnapshot('- heading /Part 1[/]2/ [level = 1]');
    assert.equal(handled, 1);
    const heading = page.locator('h1');
    await heading.evaluate(e => e.stamp = {date:new Date(1000)});
    await expect(heading).toHaveJSProperty('stamp', {date:new Date(1000)});
    await assert.rejects(expect(heading).toHaveText(/different/, {timeout:1}), error => {
      assert.equal(error.matcherResult.actual, 'Part 1/2');
      assert.deepEqual(error.matcherResult.expected, /different/);
      assert.match(error.matcherResult.ariaSnapshot, /heading "Part 1\/2"/);
      return true;
    });
    const signal = AbortSignal.timeout(150);
    await assert.rejects(expect(heading).toHaveText('never', {signal, timeout:3000}), /operation was aborted/);

    const root = await mkdtemp(join(tmpdir(), 'blood-expect-'));
    t.after(() => rm(root, {recursive:true, force:true}));
    const file = join(root, 'image.spec.ts');
    const info = {file, outputPath: () => root, project:{name}, attachments:[], attach(_, a) { this.attachments.push(a); }};
    await mkdir(file + '-snapshots');
    await writeFile(join(file + '-snapshots', 'view-' + name + '.png'), await page.screenshot());
    await runWithTestContext({info}, async () => {
      await expect(page).toHaveScreenshot('view.png');
      const image = await page.screenshot();
      expect(image).toMatchSnapshot('view.png');
      assert.throws(() => expect(image).not.toMatchSnapshot('view.png'), /should be different/);
      assert.throws(() => expect(image).toMatchSnapshot(['..', 'view.png']), /filename/);
      assert.throws(() => expect(image).toMatchSnapshot('absent.png'), /doesn't exist/);
      await page.setContent('<style>body { background: black }</style>');
      const changed = await page.screenshot();
      assert.throws(() => expect(changed).toMatchSnapshot('view.png'), /pixels .* are different/);
      expect(changed).not.toMatchSnapshot('view.png');
      const error = await expect(page).toHaveScreenshot('view.png').catch(e => e);
      assert.equal(dirname(error.matcherResult.diff), root);
      // One missing file and two comparisons with three files each.
      assert.equal(info.attachments.length, 7);
      assert.match(error.message, /pixels .* are different/);
      assert.equal((await readFile(error.matcherResult.diff)).toString('ascii', 1, 4), 'PNG');
    });
  });
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' assertions settle while page scripts are disabled', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({javaScriptEnabled:false});
    const page = await context.newPage();
    await page.setContent('<title>Plain</title><h1>Static</h1><input value="a"><noscript>fallback</noscript>' +
      '<script>document.querySelector("h1").textContent = "Scripted"</script>');
    const heading = page.locator('h1');
    await expect(heading).toHaveText('Static');
    await expect(heading).not.toHaveText('Scripted');
    await expect(heading).toHaveText(['Static']);
    await expect(heading).toBeVisible();
    await expect(page.locator('input')).toHaveValue('a');
    await expect(page.locator('h1')).toHaveCount(1);
    await expect(page.locator('#absent')).toBeHidden();
    await expect(page).toHaveTitle('Plain');
    for (const timeout of [60, 400, 3000]) {
      const started = performance.now();
      await assert.rejects(expect(heading).toHaveText('never', {timeout}), error => {
        assert.equal(error.matcherResult.actual, 'Static');
        return true;
      });
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= timeout - 5 && elapsed < timeout + 3000, timeout + ' took ' + elapsed);
    }
    const pending = expect(heading).toHaveText('Later', {timeout:3000});
    await page.setContent('<h1>Later</h1>');
    await pending;
    if (name === 'firefox') {
      assert.equal(await heading.evaluate(el => el.textContent), 'Later');
      assert.deepEqual(await heading.evaluateAll(nodes => nodes.map(el => el.tagName)), ['H1']);
      await assert.rejects(heading.evaluate(async el => el.textContent), /Cannot await/);
      await assert.rejects(expect(heading).toBeInViewport(), /not supported in Firefox with JavaScript disabled/);
      await heading.evaluate(el => el.remove());
      await expect(heading).toHaveCount(0);
    }
  });
}
