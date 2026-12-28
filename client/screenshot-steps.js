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

async function runSteps({request, first, selector = '', value, timeout, beforeCapture, afterCapture}, started) {
  // A legacy path command has its own arguments. Later steps share one format.
  let step = beforeCapture ? ['capture.screenshot.prepare', selector, value] : first ?? ['capture.screenshot', selector, value];
  const cancel = () => request('capture.screenshot.cancel', '', '').catch(() => {});
  let reason = '';
  const remaining = () => timeout ? timeout - (performance.now() - started) : Infinity;
  const expired = () => new TimeoutError('capture.screenshot: Timeout ' + timeout + 'ms exceeded' + (reason && ' ' + reason));
  // A blocked page can keep a driver command from ever answering, so the deadline
  // also covers the command in flight. The cancel is queued behind it, not awaited.
  const bounded = async work => {
    if (!timeout) return work;
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { cancel(); reject(expired()); }, Math.max(0, remaining()));
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  };
  for (let delay = 5;;) {
    const reply = await bounded(request(...step));
    if (beforeCapture && !reply) {
      try { await beforeCapture(); }
      catch (error) { await cancel(); throw error; }
      beforeCapture = undefined;
      step = ['capture.screenshot.wait', selector, value];
      continue;
    }
    if (!reply.startsWith('~')) {
      // The driver has already restored the page when it returns the image.
      if (afterCapture) await bounded(Promise.resolve().then(afterCapture));
      return reply;
    }
    reason = reply.slice(1);
    const left = remaining();
    if (left <= 0) {
      await cancel();
      throw expired();
    }
    if (!beforeCapture) step = ['capture.screenshot.wait', selector, value];
    await new Promise(resolve => setTimeout(resolve, Math.min(delay, left)));
    delay = Math.min(40, delay * 2);
  }
}
