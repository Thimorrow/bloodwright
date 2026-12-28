import { installClockInWindow } from './clock-window.js';

function timestamp(value) {
  const result = new Date(value).getTime();
  if (!Number.isFinite(result)) throw new TypeError(`Invalid date: ${value}`);
  return result;
}

function duration(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`Invalid ticks: ${value}`);
    if (value < 0) throw new TypeError('Negative ticks are not supported');
    return value;
  }
  if (value === '') return 0;
  if (typeof value !== 'string' || !/^(\d\d:){0,2}\d\d?$/.test(value))
    throw new TypeError("Clock only understands numbers, 'mm:ss' and 'hh:mm:ss'");
  const parts = value.split(':').map(Number);
  if (parts.some(part => part >= 60)) throw new TypeError(`Invalid time ${value}`);
  return parts.reduce((seconds, part) => seconds * 60 + part, 0) * 1000;
}

const bootstrap = `(${installClockInWindow})`;

export class Clock {
  #context;
  #state;

  constructor(context) { this.#context = context; }

  async install({time} = {}) { await this.#change('install', time === undefined ? undefined : timestamp(time)); }
  async setFixedTime(time) { await this.#change('setFixedTime', timestamp(time)); }
  async setSystemTime(time) { await this.#change('setSystemTime', timestamp(time)); }
  async pauseAt(time) { await this.#change('pauseAt', timestamp(time)); }
  async runFor(ticks) { await this.#change('runFor', Math.ceil(duration(ticks)), ticks); }
  async fastForward(ticks) { await this.#change('fastForward', Math.trunc(duration(ticks)), ticks); }
  async resume() { await this.#change('resume'); }

  #change(method, value, original = value) {
    const context = this.#context;
    return context._driver.run(async () => {
      if (context.isClosed()) throw Error('Context is closed');
      const stamp = Date.now();
      // An implicit clock starts at the Unix epoch. Only install() without
      // an argument explicitly chooses the current wall time.
      const before = this.#state ?? {revision:0, engine:context._driver.engine, stamp, time:0, fixed:false, paused:false, timers:false};
      const from = before.time + (before.fixed || before.paused ? 0 : Math.max(0, stamp - before.stamp));
      const next = {...before, revision:before.revision + 1, stamp, time:from};
      let step;
      switch (method) {
        case 'install':
        case 'setSystemTime':
          next.time = value ?? stamp;
          next.fixed = false;
          next.timers = true;
          break;
        case 'setFixedTime':
          next.time = value;
          next.fixed = true;
          break;
        case 'pauseAt':
          if (before.timers) {
            if (value < from) throw Error('Cannot fast-forward to the past');
            step = {ticks:value - from, jump:true, from};
          }
          if (!next.fixed) next.time = value;
          next.paused = true;
          next.timers = true;
          break;
        case 'runFor':
        case 'fastForward':
          step = {ticks:value, jump:method === 'fastForward', from};
          next.timers = true;
          if (!next.fixed) next.time += value;
          break;
        case 'resume':
          next.paused = false;
          next.timers = true;
          break;
      }
      if (!Number.isSafeInteger(next.time) || !Number.isSafeInteger(step?.ticks ?? 0))
        throw new RangeError('Clock time is outside the supported range');

      const snapshot = JSON.stringify(next);
      const source = `${bootstrap}(${snapshot});`;
      const expression = `(globalThis.__pwClock || ${bootstrap}(${JSON.stringify(before)})).apply(${snapshot}, ${JSON.stringify(step) ?? 'undefined'})`;
      const error = await context._driver.send('clock.update', {context:context._id, value:JSON.stringify({source, expression})});
      this.#state = next;
      if (error) throw Error(error);
      if (context.tracing?._recording) {
        const name = 'clock' + method[0].toUpperCase() + method.slice(1);
        const detail = original === undefined ? '' : step && method !== 'pauseAt' ? String(original) : new Date(value).toISOString();
        await context._driver.send('trace.instant', {context:context._id, selector:name, value:detail});
      }
      return next;
    }).then(state => {
      // Nobody else could resume a paused clock once this client has gone.
      const resume = state.paused ? `(clock => clock?.apply({...${JSON.stringify(state)}, paused:false, revision:${state.revision + 1},` +
        ' stamp:clock.builtins.Date.now()}))(globalThis.__pwClock)' : undefined;
      return context._browser?._shared?.onLeave(context, 'clock', resume);
    });
  }
}
