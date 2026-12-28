import type { Page, Worker } from '../index.js';

export async function expressions(page: Page, worker: Worker) {
  const number: number = await page.evaluate(123);
  const flag: boolean = await page.evaluate(false);
  const decimal: number = await worker.evaluate(5n);
  // @ts-expect-error Objects must be passed as data, not source.
  await page.evaluate({});
  return {number, flag, decimal};
}
