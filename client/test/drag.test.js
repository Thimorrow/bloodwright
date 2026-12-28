import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installInput } from '../input.js';
import { Locator } from '../locators.js';
import * as engines from '../index.js';

test('drag options stay data and invalid calls never start a gesture', async () => {
  const calls = [];
  const page = installInput({ _timeout: 420 }, async (method, selector, value) => {
    calls.push([method, selector, JSON.parse(value)]);
  });
  page._dragPoint = async (selector, {strict, trial, steps}, timeout) => { calls.push([selector, strict, trial, steps, timeout]); };
  const frame = { page: () => page };
  const source = new Locator(frame, 'text="a\\\"b"');
  const target = new Locator(frame, 'css=.target');
  for (const options of [{ steps: 0 }, { steps: 1.5 }, { timeout: -1 }, { sourcePosition: null },
    { targetPosition: { x: 2, y: Infinity } }, { force: 'yes' }, { scroll: false }])
    await assert.rejects(page.dragAndDrop('a', 'b', options));
  await assert.rejects(source.dragTo(new Locator({ page: () => page }, 'b')), /same frame/);
  await assert.rejects(source.dragTo('b'), /Locator/);
  assert.equal(calls.length, 0);
  assert.equal(await source.dragTo(target, { steps: 3, strict: false }), undefined);
  assert.deepEqual(calls, [[source._selector, true, undefined, undefined, 420], ['input.mouse.down', '', {}],
    ['css=.target', true, true, undefined, 420], ['css=.target', true, undefined, 3, 420], ['input.mouse.up', '', {}]]);
});

const boxes = `<!doctype html><style>
  body { margin: 0 } div { width: 100px; height: 100px } #b { width: 300px }
  </style><div id="a"></div><div id="b"></div>`;

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' trusted drag gestures', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, async t => {
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();
      const drag = [
        options => page.dragAndDrop('#a', '#b', options),
        options => page.locator('#a').dragTo(page.locator('#b'), options),
      ];
      for (const [index, method] of ['dragAndDrop', 'dragTo'].entries()) {
        await t.test(method + ' sends the requested moves between press and release', async () => {
          await page.setContent(boxes);
          await page.evaluate(() => {
            window.events = [];
            for (const type of ['mousemove', 'mousedown', 'mouseup'])
              document.addEventListener(type, e => window.events.push([e.type, e.clientX, e.clientY, e.buttons, e.isTrusted]));
          });
          await drag[index]({ trial: true });
          assert.deepEqual(await page.evaluate(() => window.events), []);
          await drag[index]({ steps: 4 });
          assert.deepEqual(await page.evaluate(() => window.events), [
            ['mousemove', 50, 50, 0, true], ['mousedown', 50, 50, 1, true],
            ['mousemove', 75, 75, 1, true], ['mousemove', 100, 100, 1, true],
            ['mousemove', 125, 125, 1, true], ['mousemove', 150, 150, 1, true],
            ['mouseup', 150, 150, 0, true],
          ]);
        });
        await t.test(method + ' preserves native DataTransfer and drag cancellation', async () => {
          await page.setContent(boxes);
          await page.evaluate(() => {
            const a = document.querySelector('#a'), b = document.querySelector('#b');
            a.draggable = true;
            window.events = [];
            for (const type of ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend'])
              document.addEventListener(type, e => window.events.push([type, e.isTrusted]));
            a.ondragstart = e => e.dataTransfer.setData('text/plain', 'from the source');
            b.ondragover = e => e.preventDefault();
            b.ondrop = e => {
              e.preventDefault();
              b.textContent = e.dataTransfer.getData('text/plain');
            };
          });
          await drag[index]();
          await page.expectText('#b', 'from the source');
          assert.deepEqual(await page.evaluate(() => window.events),
            ['dragstart', 'dragenter', 'dragover', 'drop', 'dragend'].map(type => [type, true]));
          await page.evaluate(() => {
            document.querySelector('#a').ondragstart = e => e.preventDefault();
            window.events = [];
          });
          await drag[index]();
          assert.deepEqual(await page.evaluate(() => window.events), [['dragstart', true]]);
        });
      }
      await t.test('Escape cancels a trusted drag before mouse release', async () => {
        await page.setContent(boxes);
        await page.evaluate(() => {
          const a = document.querySelector('#a'), b = document.querySelector('#b');
          a.draggable = true;
          window.events = [];
          a.ondragstart = e => e.dataTransfer.setData('text/plain', 'cancel me');
          b.ondragover = e => e.preventDefault();
          for (const type of ['dragstart', 'drop', 'dragend', 'mouseup'])
            document.addEventListener(type, e => window.events.push([type, e.isTrusted]));
        });
        await page.hover('#a');
        await page.mouse.down();
        await page.hover('#b');
        await page.keyboard.press('Escape');
        await page.mouse.up();
        assert.deepEqual(await page.evaluate(() => window.events),
          [['dragstart', true], ['dragend', true], ['mouseup', true]]);
      });
      await t.test('padding box offsets and late target resolution', async () => {
        await page.setContent(boxes + '<style>div { border: 5px solid }</style>');
        await page.evaluate(() => {
          document.querySelector('#b').remove();
          window.events = [];
          document.querySelector('#a').onmousedown = e => {
            window.events.push([e.offsetX, e.offsetY]);
            const b = document.createElement('div');
            b.id = 'b';
            b.onmouseup = up => window.events.push([up.offsetX, up.offsetY]);
            document.body.append(b);
          };
        });
        await drag[0]({ sourcePosition: { x: 34, y: 7 }, targetPosition: { x: 10, y: 20 } });
        assert.deepEqual(await page.evaluate(() => window.events), [[34, 7], [10, 20]]);
      });
      await t.test('strict destination failure and timeout release the mouse', async () => {
        await page.setContent(boxes);
        await page.evaluate(() => {
          window.buttons = [];
          document.onmousemove = e => window.buttons.push(e.buttons);
        });
        await assert.rejects(page.locator('#a').dragTo(page.locator('div')), /strict mode violation/);
        await page.mouse.move(200, 80);
        await assert.rejects(page.dragAndDrop('#a', '#missing', { timeout: 150 }), /Timeout 150ms exceeded[^]*#missing/);
        await page.mouse.move(201, 80);
        assert.deepEqual(await page.evaluate(() => window.buttons), [0, 0, 0, 0]);
      });
      await t.test('the dragged element may stay under the cursor', async () => {
        // Without this, Linux drags the text selected by the first gesture.
        await page.setContent(boxes + '<style>body { user-select: none }</style>');
        await page.evaluate(() => {
          const a = document.querySelector('#a');
          a.style.position = 'relative';
          let start;
          a.onmousedown = e => { start = e; };
          document.onmousemove = e => {
            if (start) Object.assign(a.style, {left:e.clientX - start.clientX + 'px', top:e.clientY - start.clientY + 'px'});
          };
          document.onmouseup = e => { window.dropped = document.elementsFromPoint(e.clientX, e.clientY).some(el => el.id === 'b'); };
        });
        for (const run of drag) {
          await page.evaluate(() => { window.dropped = false; document.querySelector('#a').style.left = '0'; document.querySelector('#a').style.top = '0'; });
          await run({ timeout: 2000 });
          assert.equal(await page.evaluate(() => window.dropped), true);
        }
      });
      await t.test('the timeout also limits the moves and prevents the drop', async () => {
        await page.setContent(boxes);
        await page.evaluate(() => {
          window.events = [];
          const a = document.querySelector('#a'), b = document.querySelector('#b');
          a.draggable = true;
          a.ondragstart = e => e.dataTransfer.setData('text/plain', 'late');
          b.ondragover = e => e.preventDefault();
          b.ondrop = () => window.events.push('drop');
        });
        const started = performance.now();
        await assert.rejects(page.dragAndDrop('#a', '#b', { steps: 100000, timeout: 700, force: true }), /Timeout 700ms exceeded/);
        assert.ok(performance.now() - started < 5000);
        assert.deepEqual(await page.evaluate(() => window.events), []);
      });
      await t.test('scroll none leaves an endpoint outside the viewport alone', async () => {
        await page.setContent(boxes + '<p style="height:3000px"></p><div id="far">Far</div>');
        await assert.rejects(page.dragAndDrop('#a', '#far', { scroll: 'none', timeout: 400 }), /Timeout 400ms exceeded/);
        assert.equal(await page.evaluate(() => scrollY), 0);
      });
      await t.test('locator.evaluate rejects invalid timeouts before running the callback', async () => {
        await page.setContent('<div id="a"></div>');
        for (const timeout of [NaN, Infinity, -1])
          for (const method of ['evaluate', 'evaluateHandle'])
            await assert.rejects(page.locator('#a')[method](el => { el.title = 'ran'; }, null, { timeout }), TypeError);
        assert.equal(await page.locator('#a').getAttribute('title'), null);
      });
    } finally {
      await browser.close();
    }
  });
}

test('chromium hover during a trusted drag across an iframe boundary', {
  skip: !process.env.CHROMIUM, timeout: 15000,
}, async t => {
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const content = '<div draggable="true">Source</div><section>Drop here</section>';
  await page.setContent(content + '<iframe style="margin-left:400px" srcdoc=\'' + content + '\'></iframe>');
  const child = page.frames()[1];
  for (const frame of [page, child]) {
    await frame.evaluate(() => {
      const source = document.querySelector('div');
      const target = document.querySelector('section');
      source.ondragstart = event => event.dataTransfer.setData('text/plain', window === top ? 'parent' : 'child');
      target.ondragover = event => event.preventDefault();
      target.ondrop = event => {
        event.preventDefault();
        if (event.isTrusted) target.textContent = event.dataTransfer.getData('text/plain');
      };
    });
  }
  for (const [from, to, expected] of [[page, child, 'parent'], [child, page, 'child']]) {
    await from.hover('div');
    await page.mouse.down();
    try {
      await to.hover('section');
      await to.hover('section');
    } finally {
      await page.mouse.up();
    }
    assert.equal(await to.textContent('section'), expected);
  }
});
