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
  const popup: Page = await page.waitForEvent('popup');
  const first: unknown = await (await popup.consoleMessages({ filter: 'all' }))[0].args()[0].jsonValue();
  return [sync, later, first, message.text()];
}
