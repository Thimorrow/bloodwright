import { setTimeout as delay } from 'node:timers/promises';
import { TimeoutError } from './errors.js';
import { runLocatorHandlers } from './locator-handlers.js';

// selectors.blood checks the scope and strictness before retaining a match.
const waitQuery = (selector, strict) => 'internal:wait=' + JSON.stringify({selector, strict});
export const strictQuery = (scope, selector) => scope.$(waitQuery(selector, true));

const contextLost = /Execution context (?:was )?destroyed|Cannot find context|Could not find object with given id|Missing injected script|belongs to a different document/i;

// Release the command queue between probes so another call can attach or
// navigate a frame. Only the matching handle is transferred to the caller.
export async function waitForSelector(scope, page, selector, options = {}, locator, owner) {
  const {state = 'visible', strict = false, signal, timeout = page._timeout ?? page.context()._timeout ?? 30000} = options;
  if (typeof selector !== 'string') throw TypeError('selector: expected string, got ' + typeof selector);
  if (options.visibility) throw Error('options.visibility is not supported, did you mean options.state?');
  if (options.waitFor && options.waitFor !== 'visible') throw Error('options.waitFor is not supported, did you mean options.state?');
  if (!['attached','visible','hidden','detached'].includes(state))
    throw Error('state: expected one of (attached|detached|visible|hidden)');
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('timeout must be a non-negative finite number');
  const end = timeout ? performance.now() + timeout : Infinity;
  const api = owner ?? (locator ? 'locator.waitFor' : scope === page ? 'page.waitForSelector' :
    scope._frame === scope ? 'frame.waitForSelector' : 'elementHandle.waitForSelector');
  const aborted = () => Object.assign(Error(api + ': The operation was aborted', {cause:signal.reason}), {name:'AbortError'});
  const failure = new TimeoutError(api + ': Timeout ' + timeout + 'ms exceeded.');
  Error.captureStackTrace(failure, waitForSelector);
  const target = locator ?? page.locator(selector);
  const waiting = 'waiting for ' + target + (state === 'attached' ? '' : ' to be ' + state);
  const observations = [];
  const callLog = () => '\nCall log:\n  - ' + [waiting, ...observations].join('\n  - ');
  const handlerFailure = (_log, reason) => {
    if (signal?.aborted) return aborted();
    if (reason) return Error(reason + callLog());
    failure.message += callLog();
    return failure;
  };
  const query = waitQuery(selector, strict);
  for (;;) {
    if (signal?.aborted) throw aborted();
    if (scope === page && page._locatorHandlers?.size)
      await runLocatorHandlers(page, end, handlerFailure, {signal, log:observations});
    let handle;
    try {
      handle = await scope.$(query);
      if (signal?.aborted) throw aborted();
      if (!handle) {
        if (state === 'hidden' || state === 'detached') return null;
      } else {
        const visible = state !== 'attached' && await page._selectorVisible(handle);
        if (signal?.aborted) throw aborted();
        if (state === 'hidden' && !visible) return null;
        if (state === 'attached' || (state === 'visible' && visible)) {
          if (options.__testHookBeforeAdoptNode) {
            await options.__testHookBeforeAdoptNode();
            // The navigation may have destroyed the handle's document.
            if (!await handle.evaluate(node => node.isConnected))
              throw Error('Element is not attached to the DOM');
          }
          if (signal?.aborted) throw aborted();
          if (locator) return;
          const result = handle;
          handle = undefined;
          return result;
        }
        const preview = String(handle).replace(/^JSHandle@/, '');
        const message = 'locator resolved to ' + (visible ? 'visible ' : 'hidden ') + preview;
        if (observations.at(-1) !== message) {
          observations.push(message);
          if (observations.length > 20) observations.shift();
        }
      }
    } catch (error) {
      if (signal?.aborted) throw aborted();
      // A detached result can be queried again. A lost scope cannot be rebound.
      const retry = ((scope === page || scope._frame === scope) && contextLost.test(error.message)) ||
        (handle && error.message.includes('Element is not attached to the DOM'));
      if (!retry || page.isClosed()) {
        if (locator && error.message.startsWith('strict mode violation:'))
          error.message = 'locator.waitFor: ' + error;
        if (!error.message.includes('\nCall log:')) error.message += callLog();
        throw error;
      }
    } finally {
      if (handle) await handle.dispose();
    }
    const left = end - performance.now();
    if (left <= 0) {
      failure.message += callLog();
      throw failure;
    }
    try {
      await delay(Math.min(left, 20), undefined, {signal});
    } catch (error) {
      if (signal?.aborted) throw aborted();
      throw error;
    }
  }
}
