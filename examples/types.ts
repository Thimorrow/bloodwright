// Compile-time checks only. This file is not a test and never runs.
import { expect, type Page } from '@playwright/test';

export async function checks(page: Page) {
  const custom = expect.extend({ toBeEven: (n: number) => ({ pass: n % 2 === 0 }) });
  const sync: void = custom(2).not.toBeEven();
  await expect(page.locator('p')).not.toHaveText(['a', /b/], { timeout: 1 });
  const later: Promise<void> = expect.poll(() => 1).toBe(1);
  await expect(Promise.reject(Error('x'))).rejects.toThrow('x');
  // @ts-expect-error A count is a number.
  await expect(page.locator('p')).toHaveCount('1');
  return [sync, later];
}
