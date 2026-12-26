import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';
import { expect } from '../expect.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' matches relative URLs against the context even after navigating elsewhere', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const baseURL = 'http://127.0.0.1:12345/app/';
    const page = await browser.newPage({baseURL});
    await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'ok'}));
    await page.goto('/outside/');
    const options = {timeout:3000};
    const [request, response, fromPredicate] = await Promise.all([
      page.waitForRequest('./{save,load}?id=1', options),
      page.waitForResponse('/app/save?id=1', options),
      page.waitForRequest(async item => item.url() === baseURL + 'save?id=1', options),
      page.goto('./save?id=1'),
    ]);
    assert.equal(request, fromPredicate);
    assert.equal(response.url(), baseURL + 'save?id=1');
    await page.waitForURL('./{save,load}?id=1', options);
    await expect(page).toHaveURL('./save?id=1', options);

    await page.setContent('<iframe src="/app/child"></iframe>');
    const child = page.frame({url:'./child'});
    assert.ok(child && child !== page.mainFrame());
    await child.waitForURL('./{child,other}', options);
    await page.waitForURL('**/save?id=1', options);
  });
}
