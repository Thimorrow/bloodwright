import type { Page, Frame, Locator } from '../index.js';

export async function checkSignals(page: Page, frame: Frame, locator: Locator, signal: AbortSignal) {
  const ordinary: Locator = await page.locator('input').normalize();
  const normalized: Locator = await page.getByRef('e2').normalize();
  await ordinary.fill('a', {signal});
  await normalized.textContent({signal, timeout: 100});
  await page.getAttribute('input', 'title', {signal, strict: true});
  await frame.getAttribute('input', 'title', {signal});
  await locator.waitFor({state: 'attached', signal});
  // @ts-expect-error AbortController itself is not a signal.
  await page.fill('input', 'a', {signal: new AbortController()});
}
