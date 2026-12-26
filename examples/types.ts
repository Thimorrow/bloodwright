// Compile-time checks only. This file is not a test and never runs.
import { expect, type Page, type ConsoleMessage } from '@playwright/test';

export async function checks(page: Page) {
  const custom = expect.extend({ toBeEven: (n: number) => ({ pass: n % 2 === 0 }) });
  const sync: void = custom(2).not.toBeEven();
  await expect(page.locator('p')).not.toHaveText(['a', /b/], { timeout: 1 });
  const later: Promise<void> = expect.poll(() => 1).toBe(1);
  await expect(Promise.reject(Error('x'))).rejects.toThrow('x');
  // @ts-expect-error A count is a number.
  await expect(page.locator('p')).toHaveCount('1');
  await page.exposeFunction('add', (a: number, b: number) => a + b);
  await page.exposeBinding('who', ({frame}) => frame.name());
  const message: ConsoleMessage = await page.waitForEvent('console', m => m.type() === 'log');
  page.once('pageerror', error => error.message);
  await page.route('**/save', route => route.fallback({method:'POST'}), {times:1});
  await page.waitForRequest(r => r.method() === 'POST');
  const response = await page.waitForResponse(r => r.status() === 201);
  const bytes: number = (await response.request().sizes()).responseBodySize;
  await expect(await page.request.get('/items')).toBeOK();
  await (await page.waitForEvent('filechooser')).element().waitForElementState('visible');
  const item = page.frameLocator('iframe').getByTestId('item');
  const box = page.frameLocator('iframe').getByRole('list');
  await item.dragTo(box, {steps: 3});
  await page.dragAndDrop('.source', '.target', {trial: true});
  await box.screenshot({mask: [item]});
  await (await item.elementHandle()).scrollIntoViewIfNeeded();
  await page.mainFrame().hover('button');
  const aria = await page.ariaSnapshotJSON({mode: 'ai'});
  if (typeof aria[0] !== 'string' && aria[0]?.ref)
    await page.getByRef(aria[0].ref).normalize();
  await (await page.$('input', {strict:true}))?.selectText();
  await page.context().clearCookies({name: /session/i});
  const popup: Page = await page.waitForEvent('popup');
  const first: unknown = await (await popup.consoleMessages({ filter: 'all' }))[0].args()[0].jsonValue();
  return [sync, later, first, message.text(), bytes];
}
