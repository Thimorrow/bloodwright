import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';
import { expect } from '../expect.js';
import { Locator } from '../locators.js';
import { restrictToVisible } from '../visible-selectors.js';

const enter = ' >> internal:control=enter-frame >> ';

test('visibility is added to the result and before nth', () => {
  for (const [selector, expected] of [
    ['div', 'div >> visible=true'],
    ['section >> div', 'section >> div >> visible=true'],
    ['div >> nth=0', 'div >> visible=true >> nth=0'],
    ['div >> nth=1 >> nth=0', 'div >> visible=true >> nth=1 >> nth=0'],
    ['div >> nth=0 >> b', 'div >> visible=true >> nth=0 >> b >> visible=true'],
    ['div >> visible=false', 'div >> visible=false'],
    ['div >> visible=false >> nth=-1', 'div >> visible=false >> nth=-1'],
    ['div >> visible=false >> b', 'div >> visible=false >> b >> visible=true'],
    ['iframe >> nth=0' + enter + 'b', 'iframe >> visible=true >> nth=0' + enter + 'b >> visible=true'],
    ['text="a >> nth=0"', 'text="a >> nth=0" >> visible=true'],
    ["text=it's >> nth=0", "text=it's >> visible=true >> nth=0"],
    ['*css=div >> b', '*css=div >> b >> visible=true'],
    ['b >> internal:has=broken', 'b >> internal:has=broken >> visible=true'],
    ['iframe >> internal:control=enter-frame', 'iframe >> internal:control=enter-frame'],
  ]) assert.equal(restrictToVisible(selector), expected);
});

test('nested selectors only filter before nth', () => {
  for (const op of ['internal:has', 'internal:has-not', 'internal:and', 'internal:or', 'internal:chain']) {
    const wrap = inner => 'div >> ' + op + '=' + JSON.stringify(inner) + ' >> visible=true';
    assert.equal(restrictToVisible(wrap('b')), wrap('b'));
    assert.equal(restrictToVisible(wrap('b >> nth=0')), wrap('b >> visible=true >> nth=0'));
  }
  assert.equal(restrictToVisible('b >> near="i >> nth=0", 50'), 'b >> near="i >> visible=true >> nth=0", 50 >> visible=true');
});

test('generated frame steps keep their index', () => {
  const step = 'iframe, frame >> nth=2' + enter;
  const filtered = 'iframe, frame >> visible=true >> nth=2' + enter;
  assert.equal(restrictToVisible(step + 'b', 1), step + 'b >> visible=true');
  assert.equal(restrictToVisible(step + step + 'b', 1), step + filtered + 'b >> visible=true');
  const chain = inner => ' >> internal:chain=' + JSON.stringify(inner);
  assert.equal(restrictToVisible(step + 'b' + chain(step + 'i'), 1), step + 'b' + chain(step + 'i') + ' >> visible=true');
});

test('locators query the restricted selector only when enabled', async () => {
  for (const enabled of [false, true]) {
    const queried = [];
    const page = {context: () => ({_locateOnlyVisible:enabled}), count: async selector => { queried.push(selector); return 1; }};
    const locator = new Locator({page: () => page, _parent:null, _prefix:''}, 'b', "locator('b')");
    await locator.count();
    await locator.first().count();
    await locator.filter({visible:false}).count();
    assert.deepEqual(queried, enabled
      ? ['b >> visible=true', 'b >> visible=true >> nth=0', 'b >> visible=false']
      : ['b', 'b >> nth=0', 'b >> visible=false']);
    assert.equal(locator._selector, 'b');
    assert.equal(String(locator.first()), "locator('b').first()");
  }
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' locateOnlyVisible', { skip: !process.env[name.toUpperCase()], timeout: 60000 }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    await assert.rejects(browser.newContext({locateOnlyVisible:'yes'}), /locateOnlyVisible must be a boolean/);
    const html = `<section hidden><button>Save</button></section>
      <section style="display:contents"><button onclick="this.textContent='Saved'">Save</button><button>Other</button></section>
      <iframe hidden srcdoc="<i>hidden</i>"></iframe>
      <iframe id=shown srcdoc="<button hidden>Inner</button><button>Inner</button>"></iframe>`;
    const plain = await browser.newPage();
    await plain.setContent(html);
    assert.equal(await plain.locator('button').count(), 3);

    const context = await browser.newContext({locateOnlyVisible:true});
    const page = await context.newPage();
    await page.setContent(html);
    const buttons = page.locator('button'), save = page.getByText('Save');
    assert.equal(await buttons.count(), 2);
    assert.equal((await page.$$('button')).length, 3);
    assert.deepEqual(await buttons.allTextContents(), ['Save', 'Other']);
    assert.equal(await buttons.last().textContent(), 'Other');
    assert.equal(await (await buttons.all())[1].textContent(), 'Other');
    assert.equal(await buttons.filter({visible:false}).count(), 1);
    assert.equal(await buttons.filter({visible:false}).first().isVisible(), false);
    await expect(page.locator('section[hidden]')).toBeHidden();
    await page.locator('section[hidden]').waitFor({state:'hidden'});
    await expect(page.locator('section').locator(save)).toHaveCount(1);
    await expect(save.and(buttons).or(page.locator('missing'))).toHaveCount(1);
    await save.click();
    await expect(buttons.first()).toHaveText('Saved');
    await expect(page.frameLocator('iframe').first().getByText('Inner')).toHaveCount(1);
    // The Frame object keeps addressing the second iframe behind a hidden one.
    const frame = await (await page.$('#shown')).contentFrame();
    await expect(frame.getByText('Inner')).toHaveCount(1);
    await frame.getByText('Inner').click();
    // A page-level snapshot does not depend on the body having a size.
    await page.setContent('<body style="margin:0"><h1 style="position:absolute">Title</h1></body>');
    await expect(page).toMatchAriaSnapshot('- heading "Title"');
  });
}
