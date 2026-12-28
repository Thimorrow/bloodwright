import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';

// A command which already reached the browser cannot be recalled. Wait for it
// so that its effects precede the rejection, but not for a blocked renderer.
const SETTLE_MS = 1000;
const scopes = new AsyncLocalStorage();

// These release resources or input state, or read the shared event stream.
// They must still run while a cancelled operation unwinds.
const cleanup = new Set(['events', 'closePage', 'page.discard', 'handle.dispose', 'handle.releaseAll',
  'handle.cancelWait', 'upload.releaseChooser', 'input.mouse.up', 'input.keyboard.up']);

export function abortError(signal, callLog) {
  // Like upstream, only an operation which had started reports its log.
  const reason = callLog === undefined ? '' : String(signal.reason?.message ?? signal.reason);
  const error = Error('The operation was aborted' + (callLog === undefined ? '' :
    ': ' + reason + (callLog || '\nCall log:') + '\n  - operation was aborted: ' + reason), {cause:signal.reason});
  error.name = 'AbortError';
  return error;
}

const abortedScope = () => {
  for (let scope = scopes.getStore(); scope; scope = scope.parent)
    if (scope.active && scope.signal.aborted) return scope;
};
const fail = scope => abortError(scope.signal, scope.callLog());

// Run an operation until its signal aborts. Commands are checked when they
// leave the driver queue, so nothing can reach the page after the rejection.
export async function abortable(signal, run, target, api) {
  const parent = scopes.getStore();
  if (!signal || (parent?.active && parent.signal === signal)) return run();
  if (signal.aborted) {
    const error = abortError(signal);
    if (api) error.message = api + ': ' + error.message;
    throw error;
  }
  const scope = {signal, parent, active:true, pending:0, idle:undefined,
    callLog:() => target === undefined ? '' : '\nCall log:\n  - waiting for ' + target};
  const stopped = Promise.withResolvers();
  let timer;
  const stop = () => {
    if (!scope.pending) return stopped.resolve();
    scope.idle = stopped.resolve;
    timer = setTimeout(stopped.resolve, SETTLE_MS);
  };
  signal.addEventListener('abort', stop, {once:true});
  const operation = scopes.run(scope, async () => run());
  try {
    const value = await Promise.race([operation, stopped.promise]);
    if (!signal.aborted) return value;
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    // An aborted scope stays active to stop whatever is still unwinding.
    if (!signal.aborted) scope.active = false;
  }
  // The caller never receives a handle which arrives late.
  operation.then(value => value?.dispose?.()).catch(() => {});
  throw fail(scope);
}

// Provide the observations of the running operation for its abort error.
export function trackCallLog(callLog) {
  const scope = scopes.getStore();
  if (scope) scope.callLog = callLog;
}

// User callbacks started by an operation are independent of its signal.
export const outsideOperation = callback => scopes.exit(callback);

// Finish a section, including its cleanup, before reporting a cancellation.
export async function settled(run) {
  const scope = scopes.getStore();
  if (!scope) return run();
  ++scope.pending;
  try { return await run(); }
  finally { if (!--scope.pending) scope.idle?.(); }
}

export async function command(method, selector, run) {
  if (method === 'events') return run();
  const scope = abortedScope();
  if (scope) {
    const inner = method === 'handle.inFrame' ? JSON.parse(selector).method : method;
    if (!cleanup.has(inner)) throw fail(scope);
  }
  return settled(run);
}

export async function pause(ms) {
  const scope = scopes.getStore();
  if (!scope?.active) return delay(ms);
  try { await delay(ms, undefined, {signal:scope.signal}); }
  catch { throw fail(scope); }
}
