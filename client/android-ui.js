import { readSocket, writeSocket } from './android-adb.js';
import { setTimeout as delay } from 'node:timers/promises';
import { TimeoutError } from './errors.js';

const stringKeys = ['clazz', 'pkg', 'res', 'desc', 'text'];
const flags = ['checkable', 'checked', 'clickable', 'enabled', 'focusable', 'focused',
  'longClickable', 'scrollable', 'selected'];
// Android key names and key codes from the pinned Playwright dispatcher
// (Apache-2.0), with Backspace and Escape aliases.
const keys = new Map([
  ["SoftLeft", 1], ["SoftRight", 2], ["Home", 3], ["Back", 4],
  ["Call", 5], ["EndCall", 6], ["0", 7], ["1", 8], ["2", 9],
  ["3", 10], ["4", 11], ["5", 12], ["6", 13], ["7", 14],
  ["8", 15], ["9", 16], ["Star", 17], ["*", 17], ["Pound", 18],
  ["#", 18], ["DialUp", 19], ["DialDown", 20], ["DialLeft", 21], ["DialRight", 22],
  ["DialCenter", 23], ["VolumeUp", 24], ["VolumeDown", 25], ["Power", 26], ["Camera", 27],
  ["Clear", 28], ["A", 29], ["B", 30], ["C", 31], ["D", 32],
  ["E", 33], ["F", 34], ["G", 35], ["H", 36], ["I", 37],
  ["J", 38], ["K", 39], ["L", 40], ["M", 41], ["N", 42],
  ["O", 43], ["P", 44], ["Q", 45], ["R", 46], ["S", 47],
  ["T", 48], ["U", 49], ["V", 50], ["W", 51], ["X", 52],
  ["Y", 53], ["Z", 54], ["Comma", 55], [",", 55], ["Period", 56],
  [".", 56], ["AltLeft", 57], ["AltRight", 58], ["ShiftLeft", 59], ["ShiftRight", 60],
  ["Tab", 61], ["\t", 61], ["Space", 62], [" ", 62], ["Sym", 63],
  ["Explorer", 64], ["Envelop", 65], ["Enter", 66], ["Del", 67], ["Grave", 68],
  ["Minus", 69], ["-", 69], ["Equals", 70], ["=", 70], ["LeftBracket", 71],
  ["(", 71], ["RightBracket", 72], [")", 72], ["Backslash", 73], ["\\", 73],
  ["Semicolon", 74], [";", 74], ["Apostrophe", 75], ["`", 75], ["Slash", 76],
  ["/", 76], ["At", 77], ["@", 77], ["Num", 78], ["HeadsetHook", 79],
  ["Focus", 80], ["Plus", 81], ["Menu", 82], ["Notification", 83], ["Search", 84],
  ["MediaPlayPause", 85], ["MediaStop", 86], ["MediaNext", 87], ["MediaPrevious", 88], ["MediaRewind", 89],
  ["MediaFastForward", 90], ["MediaPlay", 126], ["MediaPause", 127], ["MediaClose", 128], ["MediaEject", 129],
  ["MediaRecord", 130], ["ChannelUp", 166], ["ChannelDown", 167], ["AppSwitch", 187], ["Assist", 219],
  ["MediaAudioTrack", 222], ["MediaTopMenu", 226], ["MediaSkipForward", 272], ["MediaSkipBackward", 273], ["MediaStepForward", 274],
  ["MediaStepBackward", 275], ["Cut", 277], ["Copy", 278], ["Paste", 279], ["Backspace", 67],
  ["Escape", 111],
]);

function integer(value, label, min = 0) {
  if (!Number.isInteger(value) || value < min || value > 2147483647)
    throw RangeError('Invalid Android ' + label);
  return value;
}

function point(value) {
  return {x:integer(value?.x, 'x'), y:integer(value?.y, 'y')};
}

function keyCode(key) {
  const code = keys.get(key);
  if (code === undefined) throw Error('Unsupported Android key: ' + key);
  return code;
}

function direction(value) {
  if (!['up', 'down', 'left', 'right'].includes(value)) throw TypeError('Invalid Android direction');
  return value;
}

function amount(percent) {
  if (!Number.isFinite(percent) || percent < 0) throw RangeError('Invalid Android percent');
  return percent;
}

function encodeSelector(selector, level = 0) {
  if (!selector || typeof selector !== 'object' || level > 32)
    throw TypeError('Invalid Android selector');
  const out = {};
  for (const [key, value] of Object.entries(selector)) {
    if (value === undefined) continue;
    if (stringKeys.includes(key)) {
      if (value instanceof RegExp) out[key] = value.source;
      else if (typeof value === 'string') out[key] = '^' + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
      else throw TypeError('Expected string or RegExp for Android selector ' + key);
    } else if (flags.includes(key) && typeof value === 'boolean') out[key] = value;
    else if (key === 'depth') out.depth = integer(value, 'depth');
    else if (key === 'hasChild' || key === 'hasDescendant') {
      out[key] = {selector:encodeSelector(value?.selector, level + 1)};
      if (key === 'hasDescendant' && value.maxDepth !== undefined) {
        // The Java driver reads the bound from the enclosing selector.
        out.maxDepth = integer(value.maxDepth, 'maxDepth', 1);
      }
    } else throw TypeError('Unsupported Android selector field: ' + key);
  }
  if (!Object.keys(out).length) throw TypeError('Expected a non-empty Android selector');
  return out;
}

// The instrumented Android test driver accepts one connection. Commands use
// length-prefixed UTF-8 JSON, distinct from ADB's smart socket framing.
export function createAndroidUI(timeoutFor, connectDriver) {
  let socket, sequence = 0, tail = Promise.resolve();
  async function send(method, params, remaining) {
    if (!socket || socket.destroyed) {
      socket = await connectDriver(remaining);
    }
    const id = ++sequence;
    const message = Buffer.from(JSON.stringify({id, method, params:{timeout:remaining(), ...params}}));
    if (message.length > 4 * 1024 * 1024) throw RangeError('Android driver message too large');
    const header = Buffer.alloc(4);
    header.writeUInt32BE(message.length);
    let response;
    try {
      await writeSocket(socket, Buffer.concat([header, message]));
      const size = (await readSocket(socket, 4)).readUInt32BE();
      if (size === 0 || size > 4 * 1024 * 1024) throw Error('Invalid Android driver response size');
      response = JSON.parse((await readSocket(socket, size)).toString());
      if (response?.id !== id) throw Error('Unexpected Android driver response id');
    } catch (error) {
      socket.destroy();
      throw error;
    }
    if (response.error) throw Error(String(response.error));
    return response.result;
  }

  function run(action, timeout, work) {
    const ms = timeoutFor(timeout);
    const end = ms ? performance.now() + ms : Infinity;
    const expired = () => new TimeoutError('androidDevice.' + action + ': Timeout ' + ms + 'ms exceeded');
    const remaining = () => {
      if (performance.now() >= end) throw expired();
      return ms ? Math.max(1, Math.ceil(end - performance.now())) : 2147483647;
    };
    let active = false, timer, watchdog;
    const task = tail.then(async () => {
      remaining();
      active = true;
      try { return await work((method, params) => send(method, params, remaining)); }
      catch (error) {
        if (error instanceof TimeoutError || /Timed out waiting for selector/.test(error.message)) throw expired();
        throw Error('androidDevice.' + action + ': ' + error.message, {cause:error});
      } finally { active = false; clearTimeout(watchdog); }
    });
    tail = task.catch(() => {});
    if (!ms) return task;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        // The driver accepts one connection. Drain a late timeout reply
        // before sending the next command, but bound a stalled connection.
        if (active) watchdog = setTimeout(() => socket?.destroy(expired()), 1000);
        reject(expired());
      }, ms);
    });
    return Promise.race([task, limit]).finally(() => clearTimeout(timer));
  }

  async function gesture(action, method, selector, params, {speed, timeout} = {}) {
    const target = encodeSelector(selector);
    if (speed !== undefined) params.speed = integer(speed, 'speed', 1);
    await run(action, timeout, call => call(method, {selector:target, ...params}));
  }

  return {
    input: {
      async type(text) {
        if (typeof text !== 'string') throw TypeError('Expected Android input text');
        const codes = Array.from(text, char => keyCode(char.toUpperCase()));
        await run('input.type', undefined, async call => {
          for (const code of codes) await call('inputPress', {keyCode:code});
        });
      },
      async press(key) {
        await run('input.press', undefined, call => call('inputPress', {keyCode:keyCode(key)}));
      },
      async tap(position) {
        await run('input.tap', undefined, call => call('inputClick', {point:point(position)}));
      },
      async drag(from, to, steps) {
        await run('input.drag', undefined, call => call('inputDrag', {
          from:point(from), to:point(to), steps:integer(steps, 'steps', 1),
        }));
      },
      async swipe(from, segments, steps) {
        if (!Array.isArray(segments) || !segments.length) throw Error('Expected Android swipe segments');
        const path = [point(from), ...segments.map(point)];
        await run('input.swipe', undefined, call => call('inputSwipe', {segments:path, steps:integer(steps, 'steps', 1)}));
      },
    },
    async tap(selector, {duration, timeout} = {}) {
      const params = duration === undefined ? {} : {duration:integer(duration, 'duration')};
      await gesture('tap', 'click', selector, params, {timeout});
    },
    async longTap(selector, {timeout} = {}) {
      await gesture('longTap', 'longClick', selector, {}, {timeout});
    },
    async drag(selector, dest, options) {
      await gesture('drag', 'drag', selector, {dest:point(dest)}, options);
    },
    async fling(selector, dir, options) {
      await gesture('fling', 'fling', selector, {direction:direction(dir)}, options);
    },
    async pinchClose(selector, percent, options) {
      await gesture('pinchClose', 'pinchClose', selector, {percent:amount(percent)}, options);
    },
    async pinchOpen(selector, percent, options) {
      await gesture('pinchOpen', 'pinchOpen', selector, {percent:amount(percent)}, options);
    },
    async scroll(selector, dir, percent, options) {
      await gesture('scroll', 'scroll', selector, {direction:direction(dir), percent:amount(percent)}, options);
    },
    async swipe(selector, dir, percent, options) {
      await gesture('swipe', 'swipe', selector, {direction:direction(dir), percent:amount(percent)}, options);
    },
    async wait(selector, {timeout, state} = {}) {
      if (state !== undefined && state !== 'gone') throw Error('Unknown Android wait state');
      const target = encodeSelector(selector);
      await run('wait', timeout, async call => {
        if (state !== 'gone') return call('wait', {selector:target});
        // Only a missing selector counts as gone. Preserve transport errors.
        for (;;) {
          try { await call('wait', {selector:target, timeout:1}); }
          catch (error) {
            if (/Timed out waiting for selector/.test(error.message)) return;
            throw error;
          }
          await delay(50);
        }
      });
    },
    async info(selector) {
      const info = await run('info', undefined, call => call('info', {selector:encodeSelector(selector)}));
      if (!info?.bounds) throw Error('androidDevice.info: missing element bounds');
      for (const name of stringKeys) info[name] ??= '';
      return info;
    },
    async fill(selector, text, {timeout} = {}) {
      if (typeof text !== 'string') throw TypeError('Expected Android input text');
      const target = encodeSelector(selector);
      await run('fill', timeout, async call => {
        await call('click', {selector:target});
        await call('fill', {selector:target, text});
      });
    },
    async press(selector, key, {timeout} = {}) {
      const code = keyCode(key);
      const target = encodeSelector(selector);
      await run('press', timeout, async call => {
        await call('click', {selector:target});
        await call('inputPress', {keyCode:code});
      });
    },
  };
}
