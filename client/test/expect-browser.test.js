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
