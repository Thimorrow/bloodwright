// Timeout accounting for async test callbacks. Blood enforces the process
// deadline independently, including synchronous loops that block Node.
export class CallbackTimeout extends Error {}
export const INTERRUPTED = 'Test was interrupted.';

// Tests can replace the global timer.
const nativeTimeout = globalThis.setTimeout;

// Each inline host runs one callback at a time. Rejections that surface
// after its last callback are worker errors, never silently lost on exit.
let onActiveError;
export function captureWorkerErrors(errors) {
  const listener = reason => {
    const error = reason instanceof Error ? reason : Error(String(reason));
    if (onActiveError) onActiveError(error);
    else errors.push(error);
  };
  process.on('uncaughtException', listener);
  process.on('unhandledRejection', listener);
  return () => {
    process.off('uncaughtException', listener);
    process.off('unhandledRejection', listener);
  };
}

function timeoutError(kind, timeout, fixture, location) {
  let message;
  if (fixture?.own) {
    message = 'Fixture "' + fixture.title + '" timeout of ' + timeout + 'ms exceeded during ' + fixture.phase + '.';
  } else if (fixture?.phase === 'teardown' && kind === 'test') {
    message = 'Tearing down "' + fixture.title + '" exceeded the test timeout of ' + timeout + 'ms.';
  } else if (fixture && kind === 'test') {
    message = 'Test timeout of ' + timeout + 'ms exceeded while setting up "' + fixture.title + '".';
  } else if (kind === 'beforeAll' || kind === 'afterAll') {
    message = '"' + kind + '" hook timeout of ' + timeout + 'ms exceeded.';
  } else if (kind === 'beforeEach' || kind === 'afterEach') {
    message = 'Test timeout of ' + timeout + 'ms exceeded while running "' + kind + '" hook.';
  } else if (kind !== 'test') {
    message = '"' + kind + '" modifier timeout of ' + timeout + 'ms exceeded.';
  } else {
    message = 'Test timeout of ' + timeout + 'ms exceeded.';
  }
  if (fixture?.phase === 'teardown' && kind === 'test') location = undefined;
  const error = new CallbackTimeout(message);
  if (location) error.stack = error.toString() + '\n    at ' + location.file + ':' + location.line + ':' + location.column;
  return error;
}

const budget = timeout => ({timeout, elapsed:0});

export class CallbackClock {
  constructor(info, notify, debug = false) {
    this.info = info;
    this.notify = notify ?? (() => {});
    this.debug = debug;
    this.main = budget(info.timeout);
    this.lateErrors = [];
    Object.defineProperty(info, 'timeout', {
      enumerable:true,
      get: () => this.main.timeout,
      set: value => this.setTimeout(value),
    });
  }

  // Time spent under the control of a user or a debugger does not count.
  pause() {
    if (this.pausedAt !== undefined || this.debug) return;
    this.pausedAt = performance.now();
    this.running?.arm();
  }
  resume() {
    if (this.pausedAt === undefined) return;
    if (this.running) this.running.start += performance.now() - Math.max(this.pausedAt, this.running.start);
    this.pausedAt = undefined;
    this.running?.arm();
  }

  get slot() { return this.special ?? this.cleanup ?? this.main; }
  get duration() { return Math.ceil(this.main.elapsed + (this.cleanup?.elapsed ?? 0)); }
  exhausted(slot = this.slot) {
    return !this.debug && this.pausedAt === undefined && slot.timeout > 0 && slot.elapsed >= slot.timeout - 1;
  }

  setTimeout(value) {
    if (!Number.isSafeInteger(value) || value < 0) throw TypeError('Expected a non-negative timeout');
    const slot = this.running?.slot ?? this.slot;
    slot.timeout = value;
    this.running?.arm();
  }

  // The run was cancelled. Give up on the callback, but let the cleanup finish.
  interrupt() {
    this.interrupted = true;
    this.running?.expire(true);
  }

  startCleanup() {
    if (this.cleanup) return;
    const project = this.info.project.timeout ?? this.main.timeout;
    this.cleanup = budget(project && this.main.timeout ? Math.max(project, this.main.timeout) : 0);
    // Failure snapshots run before the first teardown callback. The native
    // watchdog must stop counting against the expired test deadline now.
    this.notify(this.debug || this.pausedAt !== undefined ? 0 : Math.min(4294967295, this.cleanup.timeout));
  }

  async isolated(kind, location, callback) {
    const saved = this.special;
    this.special = {...budget(this.info.project.timeout ?? this.main.timeout), kind, location};
    try { return await callback(); }
    finally { this.special = saved; }
  }

  fixture(reg) {
    const slot = reg.timeout !== undefined || reg.scope === 'worker'
      ? budget(reg.timeout ?? this.info.project.timeout ?? this.main.timeout) : undefined;
    const title = reg.title ?? reg.name;
    return (phase, callback) => {
      const current = slot ?? this.slot;
      if (phase === 'teardown' && this.exhausted(current)) return;
      return this.run(current.kind ?? 'test', callback, current.location ?? reg.location,
        {phase, title, own:Boolean(slot)}, current);
    };
  }

  async run(kind, callback, location, fixture, slot = this.slot) {
    if (this.running) throw Error('Concurrent fixture or hook on one test clock');
    const running = {slot, start:performance.now()};
    const info = this.info;
    let timer, reject, timedOut = false;
    const expiry = new Promise((_, fail) => { reject = fail; });
    const expire = (interrupted = false) => {
      timedOut = true;
      reject(interrupted ? new CallbackTimeout(INTERRUPTED) : timeoutError(kind, slot.timeout, fixture, location));
    };
    const arm = () => {
      clearTimeout(timer);
      if (this.debug || this.pausedAt !== undefined || !slot.timeout) return this.notify(0);
      // Round up because Node timers truncate fractional milliseconds.
      const left = slot.timeout - slot.elapsed - (performance.now() - running.start);
      this.notify(Math.min(4294967295, Math.max(1, Math.ceil(left))));
      if (left <= 0) expire();
      else timer = setTimeout(() => expire(), Math.min(2147483647, Math.ceil(left)));
    };
    this.running = Object.assign(running, {arm, expire});
    info._startedMono = running.start - slot.elapsed;
    onActiveError = error => {
      this.unhandledError ??= error;
      if (info.expectedStatus === 'failed' && error.matcherResult) return;
      this.retire = true;
      reject(error);
    };
    try {
      arm();
      if (this.interrupted && !this.cleanup) expire(true);
      if (timedOut) return await expiry;
      const task = Promise.resolve().then(callback);
      task.catch(error => { if (timedOut) this.lateErrors.push(error); });
      const value = await Promise.race([task, expiry]);
      // A synchronous callback can block the timer queue past its deadline.
      if (!this.debug && this.pausedAt === undefined && slot.timeout && performance.now() - running.start + slot.elapsed > slot.timeout + 1)
        throw timeoutError(kind, slot.timeout, fixture, location);
      return value;
    } catch (error) {
      if (error instanceof CallbackTimeout) info.status = 'timedOut';
      throw error;
    } finally {
      clearTimeout(timer);
      slot.elapsed += Math.max(0, (this.pausedAt ?? performance.now()) - running.start);
      onActiveError = undefined;
      this.running = undefined;
      // A teardown that ends together with its deadline still delivers its
      // output before the worker exits. The native watchdog allows 250 ms.
      if (timedOut && fixture?.phase === 'teardown') await new Promise(resolve => nativeTimeout(resolve, 50));
    }
  }
}

export function runCallback(info, kind, callback, location) {
  return info?._clock ? info._clock.run(kind, callback, location) : callback();
}
