// Serialized as an init script and evaluated in each document's main world.
export function installClockInWindow(initial) {
  const win = globalThis;
  if (win.__pwClock) {
    win.__pwClock.restore(initial);
    return win.__pwClock;
  }

  const builtins = {Date, performance, Intl, AbortSignal, Temporal:win.Temporal};
  for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback']) {
    builtins[name] = win[name]?.bind(win);
  }
  const realNow = builtins.performance.now.bind(builtins.performance);
  const realDateNow = builtins.Date.now;
  const timers = new Map();
  const firstId = 1_000_000_000;
  const maxDelay = 2_147_483_647;
  let nextId = firstId;
  let revision = -1;
  let time, fixed, anchor, origin;
  let ticks = 0;
  let timer, pump, updating, inCallback, channel, nextTask;

  function sampleTicks() {
    return anchor === undefined ? ticks : ticks + Math.max(0, realNow() - anchor);
  }

  function dateNow() {
    return Math.trunc(time + (fixed ? 0 : sampleTicks() - ticks)) || 0;
  }

  win.Date = new Proxy(builtins.Date, {
    apply: () => new builtins.Date(dateNow()).toString(),
    construct: (target, args, constructor) => Reflect.construct(target, args.length ? args : [dateNow()], constructor),
    get: (target, name, receiver) => name === 'now' ? dateNow : Reflect.get(target, name, receiver),
  });

  if (builtins.Temporal?.Now) {
    const {Instant, Now} = builtins.Temporal;
    const instant = () => Instant.fromEpochMilliseconds(dateNow());
    const zonedDateTimeISO = (zone = Now.timeZoneId()) => instant().toZonedDateTimeISO(zone);
    const methods = {
      instant, zonedDateTimeISO,
      plainDateTimeISO: zone => zonedDateTimeISO(zone).toPlainDateTime(),
      plainDateISO: zone => zonedDateTimeISO(zone).toPlainDate(),
      plainTimeISO: zone => zonedDateTimeISO(zone).toPlainTime(),
    };
    const now = new Proxy(Now, {
      get: (target, key) => Object.hasOwn(methods, key) ? methods[key] : Reflect.get(target, key),
    });
    win.Temporal = new Proxy(builtins.Temporal, {
      get: (target, key) => key === 'Now' ? now : Reflect.get(target, key),
    });
  }

  function add(handler, delay, interval, args, animation = false) {
    const id = nextId++;
    if (typeof handler !== 'function') handler = String(handler);
    const current = sampleTicks();
    if (delay === 0 && inCallback) delay = 1;
    timers.set(id, {id, handler, args, animation, due:current + delay, interval});
    schedule();
    return id;
  }

  function clear(id, nativeClear) {
    id = Number(id);
    if (id < firstId) nativeClear(id);
    else timers.delete(id);
    schedule();
  }

  function delayInMilliseconds(value) {
    const delay = Number(value) | 0;
    return Math.max(delay, 0);
  }

  function installTimers(now) {
    origin = now;
    if (builtins.AbortSignal?.timeout) {
      // Keep native signals so fetch, AbortSignal.any and onabort all observe
      // the same transition. Only the timeout is scheduled on the test clock.
      const timeout = milliseconds => {
        if (milliseconds === undefined) throw TypeError('Expected a timeout');
        const delay = Math.trunc(+milliseconds);
        if (!Number.isSafeInteger(delay) || delay < 0) throw TypeError('Invalid timeout');
        const controller = new AbortController();
        const message = initial.engine === 'chromium' ? 'signal timed out' : 'The operation timed out.';
        add(() => controller.abort(new DOMException(message, 'TimeoutError')), delay, 0, []);
        return controller.signal;
      };
      win.AbortSignal = new Proxy(builtins.AbortSignal, {
        get: (target, key) => key === 'timeout' ? timeout : Reflect.get(target, key),
      });
    }
    win.setTimeout = (handler, delay, ...args) => add(handler, delayInMilliseconds(delay), 0, args);
    win.clearTimeout = id => clear(id, builtins.clearTimeout);
    win.setInterval = (handler, delay, ...args) => {
      const ms = delayInMilliseconds(delay);
      return add(handler, ms, Math.max(ms, 1), args);
    };
    win.clearInterval = id => clear(id, builtins.clearInterval);
    win.requestAnimationFrame = handler => {
      if (typeof handler !== 'function') throw TypeError('Expected a requestAnimationFrame callback');
      return add(handler, 16 - sampleTicks() % 16, 0, [], true);
    };
    win.cancelAnimationFrame = id => clear(id, builtins.cancelAnimationFrame);
    Object.defineProperty(win, 'performance', {configurable:true, writable:true, value:new Proxy(builtins.performance, {
      get(target, name) {
        if (name === 'now') return sampleTicks;
        if (name === 'timeOrigin') return origin;
        const value = Reflect.get(target, name, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    })});
  }

  function moveTo(target) {
    if (!fixed) time += target - ticks;
    ticks = target;
  }

  function firstTimer() {
    let first;
    for (const entry of timers.values()) {
      if (!first || entry.due < first.due) first = entry;
    }
    return first;
  }

  function afterMicrotasks() {
    // A separate task lets promises and queueMicrotask drain before the next timer.
    if (!channel) {
      channel = new MessageChannel();
      channel.port1.onmessage = () => nextTask();
    }
    return new Promise(resolve => {
      nextTask = resolve;
      channel.port2.postMessage(null);
    });
  }

  async function drain(target, jump) {
    if (jump) {
      for (const entry of timers.values()) entry.due = Math.max(entry.due, target);
    }
    let error = '';
    let count = 0;
    for (let entry; (entry = firstTimer()) && entry.due <= target;) {
      if (++count > 10_000) {
        error ||= 'Clock exceeded 10000 timer callbacks in one advance';
        for (const pending of timers.values()) {
          if (pending.due <= target) pending.due = target + 1;
        }
        break;
      }
      moveTo(Math.max(ticks, entry.due));
      if (entry.interval) entry.due = ticks + entry.interval;
      else timers.delete(entry.id);
      inCallback = true;
      try {
        if (typeof entry.handler === 'function')
          Reflect.apply(entry.handler, win, entry.animation ? [ticks] : entry.args);
        else win.eval(entry.handler);
      } catch (cause) {
        error ||= String(cause) || 'Clock timer callback threw';
      }
      await afterMicrotasks();
      inCallback = false;
    }
    moveTo(target);
    return error;
  }

  function schedule() {
    builtins.clearTimeout(timer);
    if (anchor === undefined || updating || pump || !timers.size) return;
    const delay = Math.min(maxDelay, Math.max(0, Math.ceil(firstTimer().due - sampleTicks())));
    timer = builtins.setTimeout(() => {
      const target = sampleTicks();
      const started = realNow();
      anchor = undefined;
      // Real-time callbacks observe the actual execution time. Explicit steps
      // use the timer deadlines when running through a span of virtual time.
      moveTo(target);
      pump = drain(target, false).then(error => {
        if (error) builtins.setTimeout(() => { throw Error(error); }, 0);
      }).finally(() => {
        anchor = started;
        pump = undefined;
        schedule();
      });
    }, delay);
  }

  function restore(state, live = false) {
    if (state.revision <= revision) return;
    revision = state.revision;
    fixed = state.fixed;
    const elapsed = state.paused ? 0 : Math.max(0, realDateNow() - state.stamp);
    time = state.time + (fixed ? 0 : elapsed);
    anchor = state.paused ? undefined : realNow();
    if (state.timers && origin === undefined) {
      // New documents start their own performance timeline. For a live
      // install, count the time since the context issued the command.
      ticks = live ? elapsed : 0;
      installTimers(live ? state.time : time);
    }
    schedule();
  }

  async function apply(state, step) {
    if (state.revision <= revision) return '';
    updating = true;
    try {
      // A manual advance can yield between callbacks. Cancel the pending
      // real-time wakeup so it cannot start a second drain during that gap.
      builtins.clearTimeout(timer);
      if (pump) await pump;
      if (origin !== undefined) {
        // Use the same instant for every document in a running context.
        // Sampling on delivery would add protocol latency to pauseAt().
        if (step && !fixed && anchor !== undefined) moveTo(Math.max(0, ticks + step.from - time));
        else moveTo(sampleTicks());
      }
      anchor = undefined;
      if (!step) return '';
      if (origin === undefined) installTimers(step.from);
      time = step.from;
      return await drain(ticks + step.ticks, step.jump);
    } finally {
      updating = false;
      restore(state, true);
    }
  }

  const clock = {builtins, apply, restore};
  Object.defineProperty(win, '__pwClock', {value:clock, configurable:true});
  restore(initial);
  return clock;
}
