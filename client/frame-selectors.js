import { setTimeout as delay } from 'node:timers/promises';
import { TimeoutError } from './errors.js';
import { isNoMatch, isPageError } from './handles.js';
import { waitForSelector } from './selector-wait.js';

// Locators that cross a frame boundary wait in the client. The driver queue
// stays free between attempts, so the page can attach or navigate the frame.
const entersFrame = locator => locator._selector.includes('internal:control=');
const waiting = locator => '\nCall log:\n  - waiting for ' + locator;

// The driver reports this before it runs any page callback or sends input.
const replaced = /while resolving a frame/;

function deadline(locator, options, fallback) {
  const page = locator._page;
  const timeout = options?.timeout ?? page._timeout ?? page.context()._timeout ?? fallback;
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('timeout must be a non-negative finite number');
  return {timeout, end: timeout ? performance.now() + timeout : Infinity};
}

async function retry(locator, {timeout, end}, attempt, missing) {
  for (;;) {
    try { return await attempt(); }
    catch (error) {
      if (locator._page.isClosed() || isPageError(error) || !(replaced.test(error.message) || missing(error))) throw error;
    }
    const left = end - performance.now();
    if (left <= 0) throw new TimeoutError('Timeout ' + timeout + 'ms exceeded.' + waiting(locator));
    await delay(Math.min(left, 20));
  }
}

export function installFrameSelectors(Locator) {
  const {_evaluate, elementHandle} = Locator.prototype;
  Locator.prototype._evaluate = function(method, fn, arg, options) {
    if (!entersFrame(this)) return _evaluate.call(this, method, fn, arg, options);
    const attempt = () => this._page[method](this._selector, fn, arg, {...options, timeout:0});
    // Only repeat the attempt while there is no element. The callback itself
    // must never run twice, even if it navigates its own frame.
    return retry(this, deadline(this, options, 3000), attempt, isNoMatch);
  };
  Locator.prototype.elementHandle = async function(options) {
    if (!entersFrame(this)) return elementHandle.call(this, options);
    const page = this._page;
    try { return await waitForSelector(page, page, this._selector, {...options, state:'attached', strict:true}); }
    catch (error) {
      error.message = error.message.replace(String(page.locator(this._selector)), () => String(this));
      throw error;
    }
  };
  for (const method of ['innerHTML','textContent','inputValue','getAttribute','isChecked','isEnabled','isDisabled','isEditable','innerText']) {
    const read = Locator.prototype[method];
    Locator.prototype[method] = function(...args) {
      if (!entersFrame(this)) return read.apply(this, args);
      const options = args[method === 'getAttribute' ? 1 : 0];
      // Frame resolution already owns the deadline and formats the full
      // locator. Keep each strict read to a single driver observation.
      const attempt = method === 'textContent' || method === 'inputValue' || method === 'getAttribute'
        ? () => this._page._readControlOnce(null, method, this._selector, method === 'getAttribute' ? args[0] : '')
        : () => this._page[method](this._selector, ...args);
      return retry(this, deadline(this, options, 3000), attempt, error =>
        /^\w+: (Error: )?waiting for /.test(error.message) || /Execution context was destroyed/.test(error.message));
    };
  }
  // Name the locator and its chain of frames, not the internal selector.
  for (const method of ['click','dblclick','hover','check','uncheck','tap']) {
    const action = Locator.prototype[method];
    Locator.prototype[method] = async function(...args) {
      try { return await action.apply(this, args); }
      catch (error) {
        if (entersFrame(this) && error instanceof Error &&
            (error instanceof TimeoutError || /matched elements in multiple frames/.test(error.message))) {
          if (error.message.includes('\nCall log:'))
            error.message = error.message.replaceAll('waiting for ' + this._selector, () => 'waiting for ' + this);
          else error.message += waiting(this);
        }
        throw error;
      }
    };
  }
}
