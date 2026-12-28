import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from '../index.js';

test('selector waits preserve the API name and signal reason', {skip:!process.env.CHROMIUM, timeout:15000}, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<button>Save</button>');
  const handle = await page.$('button');
  const reason = new Error('stop');
  for (const [name, run] of [
    ['page.waitForSelector', opts => page.waitForSelector('button', opts)],
    ['frame.waitForSelector', opts => page.mainFrame().waitForSelector('button', opts)],
    ['elementHandle.waitForSelector', opts => handle.waitForSelector('span', opts)],
    ['locator.waitFor', opts => page.locator('button').waitFor(opts)],
  ]) {
    await assert.rejects(run({signal:AbortSignal.abort(reason)}), error =>
      error.name==='AbortError' && error.cause===reason && error.message===name+': The operation was aborted');
  }
  const controller = new AbortController();
  const waiting = page.locator('#absent').waitFor({signal:controller.signal, timeout:0});
  setTimeout(()=>controller.abort(reason),40);
  await assert.rejects(waiting, error => error.name==='AbortError' && error.cause===reason);
  await assert.rejects(page.locator('#absent').waitFor({timeout:50}), error =>
    error.name==='TimeoutError' && error.message.startsWith('locator.waitFor: Timeout 50ms exceeded.'));
  await handle.dispose();
});

for (const [name,engine] of Object.entries({chromium,firefox,webkit}))
test(name+' locator click exposes Playwright diagnostics without native dispatch prefixes', {
  skip:!process.env[name.toUpperCase()], timeout:15000,
}, async t => {
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<button>Save</button><button>Undo</button>');
  const buttons = page.getByRole('button');
  await assert.rejects(buttons.click(), error =>
    error.message.startsWith("locator.click: Error: strict mode violation: getByRole('button') resolved to 2 elements:") &&
    error.message.includes('Save') && error.message.includes('Undo'));
  await assert.rejects(buttons.click({signal:AbortSignal.abort('stop')}), error =>
    error.name==='AbortError' && error.cause==='stop' && error.message==='locator.click: The operation was aborted');
});
