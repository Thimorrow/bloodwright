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
  return copyPointerOptions({}, options, ['position'], ['trial', 'force']);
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
    await request(method, '', JSON.stringify(payload));
    await page._bindingDispatch;
  };

  page.dragAndDrop = async (source, target, options = {}) => {
    assertString(source, 'source');
    assertString(target, 'target');
    assertOptionsObject(options, 'dragAndDrop');
    const timeout = options.timeout ?? page._timeout ?? page._context?._timeout ?? 3000;
    assertFiniteNumber(timeout, 'timeout');
    if (timeout < 0 || !Number.isSafeInteger(Math.ceil(timeout)))
      throw new RangeError('timeout must be a non-negative safe number of milliseconds');
    const payload = { source, target, timeout: Math.ceil(timeout), ...assertOptionalPositiveInt(options, 'steps') };
    copyPointerOptions(payload, options, ['sourcePosition', 'targetPosition'], ['strict', 'trial', 'force']);
    if (options.signal !== undefined) throw new Error('dragAndDrop does not support AbortSignal');
    await send('input.dragAndDrop', payload);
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
