import { setTimeout as delay } from 'node:timers/promises';
import { TimeoutError } from './errors.js';

// Use one query so DOM mutations cannot change the result between counting
// and retaining the element. Release every handle on an ambiguous match.
export async function strictQuery(scope, selector) {
  const matches = await scope.$$(selector);
  if (matches.length <= 1) return matches[0] ?? null;
  await Promise.all(matches.map(handle => handle.dispose()));
  throw Error('strict mode violation: ' + selector + ' resolved to ' + matches.length + ' elements');
}

// Release the command queue between probes so another call can attach or
// navigate a frame. Only the matching handle is transferred to the caller.
export async function waitForSelector(scope, page, selector, options = {}) {
  const {state = 'visible', strict = false, timeout = page._timeout ?? page.context()._timeout ?? 3000} = options;
  if (!['attached','visible','hidden','detached'].includes(state)) throw Error('Unsupported wait state: ' + state);
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('timeout must be a non-negative finite number');
  const end = performance.now() + timeout;
  for (;;) {
    const handle = strict ? await strictQuery(scope, selector) : await scope.$(selector);
    if (!handle) {
      if (state === 'hidden' || state === 'detached') return null;
    } else {
      let retain = false;
      try {
        retain = state === 'attached' || (state === 'visible' && await page._selectorVisible(handle));
        if (retain) return handle;
        if (state === 'hidden' && !await page._selectorVisible(handle)) return null;
      } catch (error) {
        // The frame may have navigated between selecting the node and checking its box.
        if (!error.message.includes('Element is not attached to the DOM')) throw error;
      } finally {
        if (!retain) await handle.dispose();
      }
    }
    const left = end - performance.now();
    if (timeout && left <= 0)
      throw new TimeoutError('Timeout ' + timeout + 'ms exceeded\nCall log:\n  - waiting for ' + page.locator(selector) + ' to be ' + state);
    await delay(timeout ? Math.min(left, 20) : 20);
  }
}
