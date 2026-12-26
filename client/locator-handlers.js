import { setTimeout as sleep } from 'node:timers/promises';

const active = new WeakSet();
const resultPrefix = /^expect: __blood_expect_(?:retry|failed)__:/;

// A single hidden check handles missing elements and cross-origin frames.
// On a mismatch the native assertion also supplies a preview for diagnostics.
async function visibleMatch(locator) {
  try {
    await locator._assert({expression:'to.be.hidden', structured:true, retryInClient:true, timeout:0});
    return;
  } catch (error) {
    if (!resultPrefix.test(error.message)) throw error;
    const payload = error.message.replace(resultPrefix, '');
    if (!payload) return; // The document was replaced during the check.
    const observation = JSON.parse(payload);
    if (observation.error) throw Error(observation.error);
    return observation;
  }
}

export async function runLocatorHandlers(page, deadline, failure, {signal, log = []} = {}) {
  const handlers = page._locatorHandlers;
  if (!handlers?.size || active.has(page)) return;
  if (deadline <= performance.now()) throw failure(log);

  let stopped = false, callbackPending = false, timer, visible;
  const interruption = Promise.withResolvers();
  const record = message => { if (!log.includes(message)) log.push(message); };
  const stop = reason => {
    if (stopped) return;
    stopped = true;
    if (visible) record('locator resolved to visible ' + visible);
    interruption.reject(failure(log, reason));
  };
  const aborted = () => stop('operation was aborted: ' + (signal.reason?.message ?? signal.reason));
  const closed = () => stop(page._closeReason ?? 'Target page, context or browser has been closed');
  if (signal?.aborted) throw failure(log, 'operation was aborted: ' + (signal.reason?.message ?? signal.reason));
  if (page.isClosed()) throw failure(log, page._closeReason ?? 'Target page, context or browser has been closed');
  signal?.addEventListener('abort', aborted, {once:true});
  page.on('close', closed);
  const schedule = () => {
    const left = deadline - performance.now();
    if (left <= 0) { stop(); return; }
    timer = setTimeout(schedule, Math.min(2147483647, Math.ceil(left)));
  };
  if (deadline !== Infinity) schedule();

  // Keep the guard until the callback settles, even after the invoking action
  // has timed out. Callbacks can still use the page while their action unwinds.
  active.add(page);
  const checkpoint = (async () => {
    for (const entry of [...handlers]) {
      if (stopped) return;
      if (!handlers.has(entry)) continue;
      const {locator, handler, noWaitAfter} = entry;
      const match = await visibleMatch(locator);
      if (deadline <= performance.now()) stop();
      if (stopped) return;
      if (!match || !handlers.has(entry)) continue;
      if (--entry.times === 0) handlers.delete(entry);
      record('found ' + locator + ', intercepting action to run the handler');
      callbackPending = true;
      try { await handler(locator); }
      finally {
        callbackPending = false;
        if (stopped) active.delete(page);
      }
      if (deadline <= performance.now()) stop();
      if (stopped) return;
      if (noWaitAfter) continue;
      record('locator handler has finished, waiting for ' + locator + ' to be hidden');
      while (!stopped) {
        const observation = await visibleMatch(locator);
        if (!observation) break;
        visible = observation.preview;
        const left = deadline - performance.now();
        if (left <= 0) { stop(); return; }
        if (!stopped) await sleep(Math.min(20, left));
      }
      visible = undefined;
    }
  })();
  try {
    await Promise.race([checkpoint, interruption.promise]);
    if (deadline <= performance.now()) throw failure(log);
    return handlers.size > 0;
  } finally {
    stopped = true;
    if (!callbackPending) active.delete(page);
    clearTimeout(timer);
    signal?.removeEventListener('abort', aborted);
    page.off('close', closed);
  }
}
