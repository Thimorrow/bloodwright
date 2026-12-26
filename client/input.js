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

export function installInput(page, request) {
  const send = async (method, payload) => {
    await request(method, '', JSON.stringify(payload));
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
    for (const key of ['sourcePosition', 'targetPosition']) {
      const point = options[key];
      if (point === undefined) continue;
      assertFiniteNumber(point?.x, key + '.x');
      assertFiniteNumber(point?.y, key + '.y');
      payload[key] = { x: point.x, y: point.y };
    }
    for (const key of ['strict', 'trial', 'force']) {
      if (options[key] === undefined) continue;
      if (typeof options[key] !== 'boolean') throw new TypeError(key + ' must be a boolean');
      payload[key] = options[key];
    }
    if (options.scroll !== undefined) {
      if (!['auto', 'none'].includes(options.scroll)) throw new TypeError('scroll must be auto or none');
      payload.scroll = options.scroll;
    }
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
