import { TimeoutError } from './errors.js';
import { abortable, abortError, pause, settled, trackCallLog } from './abort.js';

const BUTTONS = new Set(['left', 'right', 'middle']);

function assertString(value, name) {
  if (typeof value !== 'string')
    throw new TypeError(`${name} must be a string`);
}

function assertFiniteNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new TypeError(`${name} must be a finite number`);
}

function assertOptionalDelay(options) {
  if (options === undefined || options.delay === undefined)
    return {};
  const { delay } = options;
  if (typeof delay !== 'number' || !Number.isFinite(delay) || delay < 0)
    throw new RangeError('delay must be a non-negative finite number');
  return { delay };
}

function assertOptionalPositiveInt(options, key) {
  if (options === undefined || options[key] === undefined)
    return {};
  const value = options[key];
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${key} must be a positive integer`);
  return { [key]: value };
}

function assertOptionalButton(options) {
  if (options === undefined || options.button === undefined)
    return {};
  const { button } = options;
  if (typeof button !== 'string' || !BUTTONS.has(button))
    throw new TypeError(`Unsupported mouse button: ${String(button)}`);
  return { button };
}

function assertOptionsObject(options, name) {
  if (options !== undefined && (typeof options !== 'object' || options === null))
    throw new TypeError(`${name} options must be an object`);
}

// Copy only the supported fields. Positions are relative to the padding box.
function copyPointerOptions(payload, options, positions, flags) {
  for (const key of positions) {
    const point = options[key];
    if (point === undefined) continue;
    const {x, y} = point ?? {};
    assertFiniteNumber(x, key + '.x');
    assertFiniteNumber(y, key + '.y');
    payload[key] = {x, y};
  }
  for (const key of flags) {
    const value = options[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new TypeError(key + ' must be a boolean');
    payload[key] = value;
  }
  const {scroll} = options;
  if (scroll !== undefined) {
    if (!['auto', 'none'].includes(scroll)) throw new TypeError('scroll must be auto or none');
    payload.scroll = scroll;
  }
  return payload;
}

export function pointerOptions(options, method) {
  assertOptionsObject(options, method);
  const payload = copyPointerOptions({}, options, ['position'], ['trial', 'force']);
  if (method === 'click') {
    if (options.strict !== undefined && typeof options.strict !== 'boolean') throw TypeError('strict must be a boolean');
    Object.assign(payload, {strict:options.strict ?? false}, assertOptionalButton(options),
      assertOptionalPositiveInt(options, 'steps'), assertOptionalPositiveInt(options, 'clickCount'));
  }
  return payload;
}

const actionReasons = new Map([
  ['inert', 'element is inert'], ['disabled', 'element is not enabled'],
  ['hidden', 'element is not visible'], ['empty box', 'element is not visible'],
  ['moving', 'element is not stable'], ['replaced', 'element was detached from the DOM, retrying'],
]);

// The driver yields between short attempts. Keep a bounded log of the actual
// observations across those attempts, including the last useful hit test.
export function actionProgress(method, selector, options, timeout, end) {
  const {signal, trial} = options;
  const lines = [];
  const log = line => {
    if (lines.at(-1)?.line === line) ++lines.at(-1).count;
    else lines.push({line, count:1});
    if (lines.length > 12) lines.shift();
  };
  const callLog = () => '\nCall log:\n  - waiting for ' + selector + lines.map(({line, count}) =>
    '\n  - ' + (count > 1 ? count + ' × ' : '') + line).join('');
  trackCallLog(callLog);
  const expired = () => new TimeoutError('Timeout ' + timeout + 'ms exceeded.' + callLog());
  function check() {
    if (signal?.aborted) throw abortError(signal, callLog());
    if (timeout && performance.now() >= end) throw expired();
  }
  // Once input was committed, only its deadline can end the wait early.
  async function wait(promise, committed = false) {
    const cancel = committed ? undefined : signal;
    if (!timeout && !cancel) return promise;
    const stopped = Promise.withResolvers();
    const abort = () => stopped.reject(abortError(cancel, callLog()));
    cancel?.addEventListener('abort', abort, {once:true});
    const timer = timeout && setTimeout(() => stopped.reject(expired()), Math.max(1, end - performance.now()));
    try {
      if (cancel?.aborted) abort();
      return await Promise.race([promise, stopped.promise]);
    } finally {
      clearTimeout(timer);
      cancel?.removeEventListener('abort', abort);
    }
  }
  let covered = 0;
  async function retry(message) {
    const prefix = method + ' ' + selector + ': ';
    const state = message.startsWith(prefix) ? message.slice(prefix.length).replace(/ after \d+ ms$/, '') : message;
    if (state !== 'frame timeout') {
      const reason = actionReasons.get(state) ?? state.replace(/: covered$/, '');
      const waiting = method === 'hover' ? 'visible and stable' : 'visible, enabled and stable';
      const detail = state === 'missing' ? 'waiting for ' + selector :
        'waiting for element to be ' + waiting + '\n    - ' + reason;
      log(detail + '\n    - retrying ' + method + ' action' + (trial ? ' (trial run)' : ''));
    }
    check();
    if (!state.endsWith(': covered')) { covered = 0; return; }
    const delay = [20, 100, 100, 500][Math.min(covered++, 3)];
    log('waiting ' + delay + 'ms');
    await pause(timeout ? Math.max(0, Math.min(delay, end - performance.now())) : delay);
  }
  return {log, check, wait, retry, expired};
}

export function tapOptions(options) {
  const payload = pointerOptions(options, 'tap');
  if (options.strict !== undefined && typeof options.strict !== 'boolean') throw TypeError('strict must be a boolean');
  const {modifiers} = options;
  if (modifiers !== undefined && (!Array.isArray(modifiers) ||
      !Array.from(modifiers).every(key => ['Alt','Control','ControlOrMeta','Meta','Shift'].includes(key))))
    throw TypeError('Expected an array of keyboard modifiers');
  return {...payload, strict:options.strict, modifiers};
}

export function installInput(page, request) {
  const send = async (method, payload) => {
    try {
      await request(method, '', JSON.stringify(payload));
      await page._bindingDispatch;
    } finally { await page._driver?._doSlowMo?.(page); }
  };

  // The native gesture waits for both endpoints in one command and holds the
  // driver meanwhile. Split it so that other calls can prepare the target and
  // a cancellation can take effect between them and release the button.
  async function drag(source, target, options, timeout) {
    const end = timeout ? performance.now() + timeout : Infinity;
    const {signal, strict, trial, force, scroll, steps} = options;
    const point = (selector, position, extra) =>
      page._dragPoint(selector, {signal, strict, trial, force, scroll, position, ...extra}, timeout, end);
    try {
      await point(source, options.sourcePosition);
      if (trial) return void await point(target, options.targetPosition);
      await settled(async () => {
        await request('input.mouse.down', '', '{}');
        try {
          // Check the target before the move. The page may keep the dragged
          // element under the cursor, which then covers the target.
          if (!force) await point(target, options.targetPosition, {trial:true});
          await point(target, options.targetPosition, {force:true, steps});
        }
        finally { await request('input.mouse.up', '', '{}'); }
      });
      await page._bindingDispatch;
    } finally { await page._driver?._doSlowMo?.(page); }
  }

  page.dragAndDrop = async (source, target, options = {}) => {
    assertString(source, 'source');
    assertString(target, 'target');
    assertOptionsObject(options, 'dragAndDrop');
    const timeout = options.timeout ?? page._timeout ?? page._context?._timeout ?? 30000;
    assertFiniteNumber(timeout, 'timeout');
    if (timeout < 0 || !Number.isSafeInteger(Math.ceil(timeout)))
      throw new RangeError('timeout must be a non-negative safe number of milliseconds');
    const payload = { source, target, timeout: Math.ceil(timeout), ...assertOptionalPositiveInt(options, 'steps') };
    copyPointerOptions(payload, options, ['sourcePosition', 'targetPosition'], ['strict', 'trial', 'force']);
    return abortable(options.signal, () => drag(source, target, options, payload.timeout), source);
  };

  page.keyboard = {
    down(key) {
      assertString(key, 'key');
      return send('input.keyboard.down', { key });
    },
    up(key) {
      assertString(key, 'key');
      return send('input.keyboard.up', { key });
    },
    insertText(text) {
      assertString(text, 'text');
      return send('input.keyboard.insertText', { text });
    },
    type(text, options) {
      assertString(text, 'text');
      assertOptionsObject(options, 'keyboard.type');
      return send('input.keyboard.type', { text, ...assertOptionalDelay(options) });
    },
    press(key, options) {
      assertString(key, 'key');
      assertOptionsObject(options, 'keyboard.press');
      return send('input.keyboard.press', { key, ...assertOptionalDelay(options) });
    },
  };

  page.mouse = {
    move(x, y, options) {
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      assertOptionsObject(options, 'mouse.move');
      return send('input.mouse.move', { x, y, ...assertOptionalPositiveInt(options, 'steps') });
    },
    down(options) {
      assertOptionsObject(options, 'mouse.down');
      return send('input.mouse.down', {
        ...assertOptionalButton(options),
        ...assertOptionalPositiveInt(options, 'clickCount'),
      });
    },
    up(options) {
      assertOptionsObject(options, 'mouse.up');
      return send('input.mouse.up', {
        ...assertOptionalButton(options),
        ...assertOptionalPositiveInt(options, 'clickCount'),
      });
    },
    click(x, y, options) {
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      assertOptionsObject(options, 'mouse.click');
      return send('input.mouse.click', {
        x,
        y,
        ...assertOptionalButton(options),
        ...assertOptionalPositiveInt(options, 'clickCount'),
        ...assertOptionalDelay(options),
        ...assertOptionalPositiveInt(options, 'steps'),
      });
    },
    dblclick(x, y, options) {
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      assertOptionsObject(options, 'mouse.dblclick');
      return send('input.mouse.dblclick', {
        x,
        y,
        ...assertOptionalButton(options),
        ...assertOptionalDelay(options),
        ...assertOptionalPositiveInt(options, 'steps'),
      });
    },
    wheel(deltaX, deltaY) {
      assertFiniteNumber(deltaX, 'deltaX');
      assertFiniteNumber(deltaY, 'deltaY');
      return send('input.mouse.wheel', { deltaX, deltaY });
    },
  };

  page.touchscreen = {
    tap(x, y) {
      assertFiniteNumber(x, 'x');
      assertFiniteNumber(y, 'y');
      return send('input.touchscreen.tap', { x, y });
    },
  };

  return page;
}
