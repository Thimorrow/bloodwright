import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, firefox, webkit } from '../index.js';
import { formatLocator, locatorDescription, parseLocator } from '../recorder/locators.js';

test('locators are formatted per language and parsed without evaluation', () => {
  const selector = 'internal:role=button[name="Say \\"hi\\""i]';
  assert.equal(formatLocator('javascript', selector), `getByRole('button', { name: 'Say "hi"' })`);
  assert.equal(formatLocator('python', selector), `get_by_role("button", name="Say \\"hi\\"")`);
  assert.equal(parseLocator(`getByRole('button', { name: 'Say "hi"' })`)('data-testid'), selector);
  globalThis.recorderEvaluated = false;
  try { parseLocator('locator((globalThis.recorderEvaluated = true, "a"))')('data-testid'); } catch {}
  assert.equal(globalThis.recorderEvaluated, false);
  delete globalThis.recorderEvaluated;
});

test('locator descriptions preserve quoted separators and remove intermediate labels', () => {
  assert.equal(locatorDescription('python', 'button >> internal:describe="A >> B"'), 'A >> B');
  assert.equal(locatorDescription('javascript', 'main >> internal:describe="A" >> div'),
    "locator('main').locator('div')");
  assert.equal(locatorDescription('javascript', 'main >> internal:describe=bad'), 'main >> internal:describe=bad');
});

for (const type of [chromium, firefox, webkit]) {
  test(type.name() + ' recorder', { skip: !process.env[type.name().toUpperCase()], timeout: 40000 }, async t => {
    const browser = await type.launch();
    try {
      await t.test('records actions and ignores forged messages', async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        const actions = [];
        await context._startRecording({ language: 'javascript' }, { actionAdded: (page, action) => actions.push(action) });
        await page.setContent('<label>Name <input></label><button>Save</button>');
        await page.evaluate(() => window.__blood_recorder__(JSON.stringify({ type: 'action', action: { name: 'evaluate', selector: 'x' } })));
        await page.getByRole('button', { name: 'Save' }).click();
        for (let i = 0; i < 40 && !actions.some(a => a.name === 'click'); i++) await page.waitForTimeout(50);
        assert(actions.some(a => a.name === 'click'));
        assert(!actions.some(a => a.name === 'evaluate'));
        await context._stopRecording();
        await context.close();
      });
      await t.test('console selectors resolve in a running recorder', async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        await context._showRecorder({window:false});
        await page.setContent('<button>Save</button>');
        assert.equal(await page.evaluate(() => {
          const button = document.querySelector('button');
          return window.playwright.$(window.playwright.selector(button)) === button;
        }), true);
        await context.close();
      });
      await t.test('pickLocator resolves to the clicked element and can be cancelled', async () => {
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.setContent('<button onclick="window.hit = true">Save</button>');
        const picked = page.pickLocator();
        await page.waitForTimeout(500);
        const box = await page.getByRole('button').boundingBox();
        await page.mouse.move(box.x + 5, box.y + 5);
        await page.mouse.down();
        await page.mouse.up();
        assert.equal(await (await picked).textContent(), 'Save');
        assert.equal(await page.evaluate(() => window.hit), undefined);
        const cancelled = assert.rejects(page.pickLocator());
        await page.waitForTimeout(200);
        await page.cancelPickLocator();
        await cancelled;
        await context.close();
      });
      await t.test('context bindings survive the first navigation of a popup', async () => {
        const server = createServer((_, response) => response.setHeader('content-type', 'text/html').end('<p>x</p>')).listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
          const url = 'http://127.0.0.1:' + server.address().port;
          for (let i = 0; i < 5; i++) {
            const context = await browser.newContext();
            await context.exposeBinding('ping', () => 'pong');
            const page = await context.newPage();
            await page.goto(url);
            await page.setContent('<a target=_blank rel=noopener href="' + url + '/popup">link</a>');
            const opened = context.waitForEvent('page', { timeout: 5000 });
            await page.click('a');
            const popup = await opened;
            await popup.waitForURL('**/popup');
            assert.equal(await popup.evaluate(() => window.ping()), 'pong');
            await context.close();
          }
        } finally { server.close(); }
      });
      await t.test('click honors the mouse button', async () => {
        const page = await browser.newPage();
        await page.setContent('<div id="a" style="height:50px">a</div>');
        await page.evaluate(() => { window.seen = []; document.addEventListener('mousedown', e => window.seen.push(e.button)); });
        await page.click('#a', { button: 'right' });
        await page.click('#a', { button: 'middle' });
        await page.click('#a');
        assert.deepEqual(await page.evaluate(() => window.seen), [2, 1, 0]);
        await assert.rejects(page.click('#a', { button: 'side' }));
        await page.close();
      });
    } finally { await browser.close(); }
  });
}

test('inspector parses nested selectors and respects language syntax', () => {
  const parse = (language, code) => parseLocator(code, language)('data-pw');
  assert.equal(parse('python', 'frame_locator("iframe").first.get_by_text(r"  a\\b")'),
    'iframe >> nth=0 >> internal:control=enter-frame >> internal:text="  a\\\\b"i');
  assert.equal(parse('javascript', "locator('div').filter({ hasNotText: /x/i, has: getByTestId('ok') })"),
    'div >> internal:has-not-text=/x/i >> internal:has=' + JSON.stringify('internal:testid=[data-pw="ok"s]'));
  assert.equal(parse('java', 'getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setPressed(false))'),
    'internal:role=button[pressed=false]');
  assert.equal(parse('csharp', 'GetByText(new Regex(@"a\\d", RegexOptions.IgnoreCase))'), 'internal:text=/a\\d/i');
  assert.throws(() => parse('javascript', 'get_by_text("x")'), SyntaxError);
  assert.throws(() => parse('javascript', 'getByText(`hello ${name}`)'), SyntaxError);
  assert.throws(() => parse('javascript', 'locator("x").filter({has: process.exit()})'), SyntaxError);
});
