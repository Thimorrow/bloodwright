import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as engines from '../index.js';
import { pointerOptions } from '../input.js';

test('pointer options accept only finite coordinates and supported flags', () => {
  for (const options of [{position:null}, {position:{x:1}}, {position:{x:Infinity,y:0}},
    {trial:1}, {force:'yes'}, {scroll:false}])
    assert.throws(() => pointerOptions(options, 'check'), TypeError);
  const position = {x:2, y:3, toJSON:() => 'ignored'};
  assert.deepEqual(pointerOptions({position, trial:true, scroll:'none'}, 'hover'),
    {position:{x:2,y:3}, trial:true, scroll:'none'});
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' trusted pointer and focus actions', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, async t => {
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();

      await t.test('a trial and an already satisfied check send no input', async () => {
        await page.setContent(`<!doctype html><style>
          body {margin:0} label {display:block; border:4px solid; width:160px; height:40px}
          </style><label for=box>Toggle</label><input id=box type=checkbox hidden>`);
        await page.evaluate(() => {
          window.presses = [];
          document.addEventListener('mousedown', e => presses.push([e.isTrusted,e.clientX,e.clientY]));
        });
        const label = page.locator('label');
        await label.setChecked(true, {trial:true});
        assert.equal(await label.isChecked(), false);
        assert.deepEqual(await page.evaluate(() => presses), []);
        await page.setChecked('label', true, {position:{x:12,y:14}});
        await label.check();
        await label.uncheck({trial:true});
        assert.equal(await label.isChecked(), true);
        assert.deepEqual(await page.evaluate(() => presses), [[true,16,18]]);
      });

      await t.test('rechecks the goal after hover and never retries a canceled click', async () => {
        await page.setContent(`<input type=checkbox id=box style="margin:100px">
          <script>
            window.clicks = [];
            box.onmousemove = () => box.checked = true;
            box.onclick = e => { clicks.push(e.isTrusted); e.preventDefault() };
          </script>`);
        await page.check('#box');
        assert.equal(await page.isChecked('#box'), true);
        assert.deepEqual(await page.evaluate(() => clicks), []);
        await page.evaluate(() => { box.onmousemove = null; });
        await assert.rejects(page.uncheck('#box'), /did not change its state/);
        assert.deepEqual(await page.evaluate(() => clicks), [true]);
      });

      await t.test('waits for label controls and yields to commands that enable them', async () => {
        await page.setContent('<label for=box>Toggle</label><input id=box type=checkbox disabled>');
        const checking = page.check('label', {timeout:2000});
        await page.evaluate(() => { box.disabled = false; });
        await checking;
        assert.equal(await page.isChecked('#box'), true);
        await page.setContent('<input type=radio checked onclick="window.clicked=true">');
        await assert.rejects(page.uncheck('input'), /Cannot uncheck radio button/);
        assert.equal(await page.evaluate(() => window.clicked), undefined);
      });

      await t.test('no scrolling on request and instant retries around a sticky header', async () => {
        await page.setContent(`<!doctype html><style>
          html {scroll-behavior:smooth} body {margin:0} header {position:fixed; inset:0 0 60px}
          div {height:2000px}</style>
          <header></header><div></div><button onclick="window.trusted=event.isTrusted">go</button><div></div>`);
        const button = page.locator('button');
        await assert.rejects(button.hover({scroll:'none',timeout:150}), /outside of the viewport/);
        await assert.rejects(button.click({scroll:'none',timeout:150}), /outside of the viewport/);
        assert.equal(await page.evaluate(() => scrollY), 0);
        await button.click({timeout:2000});
        assert.equal(await page.evaluate(() => window.trusted), true);
      });

      await t.test('keeps literal frame syntax in a text locator', async () => {
        const text = 'left >> internal:control=enter-frame >> right';
        await page.setContent('<button onclick="window.clicked=event.isTrusted"></button>');
        await page.evaluate(value => document.querySelector('button').textContent = value, text);
        const button = page.getByText(text, {exact:true});
        await button.focus();
        assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON');
        await button.click();
        assert.equal(await page.evaluate(() => window.clicked), true);
      });

      await t.test('a frame trial never moves or clicks the mouse, real input honors position and modifiers', async () => {
        await page.setContent('<iframe></iframe>');
        const frame = page.frames()[1];
        await frame.setContent('<button style="margin:15px;width:100px;height:60px">Click</button>');
        await frame.evaluate(() => {
          window.presses = [];
          window.moves = 0;
          document.addEventListener('mousemove', () => window.moves++);
          document.addEventListener('mousedown', e => window.presses.push([e.isTrusted,e.shiftKey,e.offsetX,e.offsetY]));
        });
        const options = {position:{x:6, y:8}, modifiers:['Shift']};
        await frame.click('button', {...options, trial:true});
        assert.deepEqual(await frame.evaluate(() => [window.moves, window.presses]), [0,[]]);
        await frame.click('button', options);
        assert.deepEqual(await frame.evaluate(() => window.presses), [[true,true,6,8]]);
        await assert.rejects(frame.click('#absent', {timeout:80}), engines.errors.TimeoutError);
      });

      await t.test('focus and blur dispatch exposed callbacks before returning', async () => {
        await page.setContent('<input>');
        const calls = [];
        await page.exposeFunction('recordFocus', type => calls.push(type));
        await page.evaluate(() => {
          for (const type of ['focus','blur'])
            document.querySelector('input').addEventListener(type, e => recordFocus(e.type));
        });
        await page.locator('input').focus({timeout:1000});
        assert.deepEqual(calls, ['focus']);
        await page.blur('input');
        assert.deepEqual(calls, ['focus','blur']);
      });
    } finally { await browser.close(); }
  });
}
