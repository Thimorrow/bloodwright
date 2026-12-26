import { TimeoutError } from './errors.js';

const queues = new WeakMap();

// The driver prepares the page, waits and captures in separate short commands.
// It answers "~reason" while it has to wait. Other commands can run in between,
// but a second screenshot of the page would undo the preparation of the first.
export function takeScreenshot(page, options) {
  const started = performance.now();
  const result = (queues.get(page) ?? Promise.resolve()).then(() => runSteps(options, started));
  queues.set(page, result.catch(() => {}));
  return result;
}

async function runSteps({request, first, selector = '', value, timeout, beforeCapture}, started) {
  // A legacy path command has its own arguments. Later steps share one format.
  let step = beforeCapture ? ['capture.screenshot.prepare', selector, value] : first ?? ['capture.screenshot', selector, value];
  const cancel = () => request('capture.screenshot.cancel', '', '').catch(() => {});
  for (let delay = 5;;) {
    const reply = await request(...step);
    if (beforeCapture && !reply) {
      try { await beforeCapture(); }
      catch (error) { await cancel(); throw error; }
      beforeCapture = undefined;
      step = ['capture.screenshot.wait', selector, value];
      continue;
    }
    if (!reply.startsWith('~')) return reply;
    const left = timeout ? timeout - (performance.now() - started) : Infinity;
    if (left <= 0) {
      await cancel();
      throw new TimeoutError('capture.screenshot: Timeout ' + timeout + 'ms exceeded ' + reply.slice(1));
    }
    if (!beforeCapture) step = ['capture.screenshot.wait', selector, value];
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, left)));
    delay = Math.min(40, delay * 2);
  }
}
