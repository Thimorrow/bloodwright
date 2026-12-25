import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installInput } from '../input.js';

function makePage() {
  const calls = [];
  const page = {};
  installInput(page, async (method, selector, value) => {
    calls.push([method, selector, JSON.parse(value)]);
    return '';
  });
  return { page, calls };
}

test('installInput attaches keyboard, mouse, and touchscreen and serializes payloads', async () => {
  const { page, calls } = makePage();

  await page.keyboard.down('Shift');
  await page.keyboard.up('Shift');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Enter', { delay: 15 });
  await page.keyboard.type('hi 🐝', { delay: 5 });
  await page.keyboard.insertText('Zoë "test"');

  await page.mouse.move(10, 20);
  await page.mouse.move(30, 40, { steps: 4 });
  await page.mouse.down();
  await page.mouse.down({ button: 'right', clickCount: 2 });
  await page.mouse.up({ button: 'right', clickCount: 2 });
  await page.mouse.click(50, 60);
  await page.mouse.click(70, 80, { button: 'middle', clickCount: 3, delay: 10, steps: 2 });
  await page.mouse.dblclick(90, 100, { button: 'left', delay: 8, steps: 3 });
  await page.mouse.wheel(-12, 120);

  await page.touchscreen.tap(15, 25);

  assert.deepEqual(calls, [
    ['input.keyboard.down', '', { key: 'Shift' }],
    ['input.keyboard.up', '', { key: 'Shift' }],
    ['input.keyboard.press', '', { key: 'Control+a' }],
    ['input.keyboard.press', '', { key: 'Enter', delay: 15 }],
    ['input.keyboard.type', '', { text: 'hi 🐝', delay: 5 }],
    ['input.keyboard.insertText', '', { text: 'Zoë "test"' }],
    ['input.mouse.move', '', { x: 10, y: 20 }],
    ['input.mouse.move', '', { x: 30, y: 40, steps: 4 }],
    ['input.mouse.down', '', {}],
    ['input.mouse.down', '', { button: 'right', clickCount: 2 }],
    ['input.mouse.up', '', { button: 'right', clickCount: 2 }],
    ['input.mouse.click', '', { x: 50, y: 60 }],
    ['input.mouse.click', '', { x: 70, y: 80, button: 'middle', clickCount: 3, delay: 10, steps: 2 }],
    ['input.mouse.dblclick', '', { x: 90, y: 100, button: 'left', delay: 8, steps: 3 }],
    ['input.mouse.wheel', '', { deltaX: -12, deltaY: 120 }],
    ['input.touchscreen.tap', '', { x: 15, y: 25 }],
  ]);
});

test('installInput validates arguments before sending requests', async () => {
  const { page, calls } = makePage();

  assert.throws(() => page.keyboard.down(123), TypeError);
  assert.throws(() => page.keyboard.up(null), TypeError);
  assert.throws(() => page.keyboard.insertText(undefined), TypeError);
  assert.throws(() => page.keyboard.type('a', { delay: -1 }), RangeError);
  assert.throws(() => page.keyboard.press('a', { delay: Number.NaN }), RangeError);
  assert.throws(() => page.keyboard.press('a', null), TypeError);

  assert.throws(() => page.mouse.move(Number.POSITIVE_INFINITY, 0), TypeError);
  assert.throws(() => page.mouse.move(0, 0, { steps: 0 }), RangeError);
  assert.throws(() => page.mouse.move(0, 0, { steps: 1.5 }), RangeError);
  assert.throws(() => page.mouse.down({ button: 'back' }), TypeError);
  assert.throws(() => page.mouse.up({ clickCount: 0 }), RangeError);
  assert.throws(() => page.mouse.click(0, 0, { button: 'unknown' }), TypeError);
  assert.throws(() => page.mouse.dblclick(0, 0, { delay: -5 }), RangeError);
  assert.throws(() => page.mouse.wheel(0, Number.NaN), TypeError);

  assert.throws(() => page.touchscreen.tap('1', 2), TypeError);
  assert.throws(() => page.touchscreen.tap(1, Number.NEGATIVE_INFINITY), TypeError);

  assert.equal(calls.length, 0);
});

test('installInput propagates request rejections and preserves return void', async () => {
  const page = {};
  installInput(page, async method => {
    if (method === 'input.keyboard.down') throw new Error('boom');
    return 'ignored';
  });

  await assert.rejects(() => page.keyboard.down('Escape'), /boom/);
  assert.equal(await page.mouse.move(1, 2), undefined);
});
