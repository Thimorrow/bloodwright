import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from '../bench/node_modules/playwright-core/index.mjs';
import { ZipWriter } from '../client/har-zip.js';
import { traceViewerHTML } from './reference-ui-page.mjs';
import { parseTraceZip } from './reference-ui-trace.mjs';

let browser;
before(async () => { browser = await chromium.launch({ chromiumSandbox: true }); });
after(async () => browser?.close());

async function openViewer(t, events, result) {
  const zip = new ZipWriter();
  await zip.add('trace.trace', Buffer.from(events.map(e => JSON.stringify(e)).join('\n')));
  const traceData = await parseTraceZip(Buffer.concat([...zip.output()]));
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  const origin = 'http://127.0.0.1:17301';
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: traceViewerHTML({ uiOrigin: origin }) }));
  await page.goto(origin);
  await page.evaluate(payload => window.postMessage({ type: 'render', payload }, location.origin), { traceData, result });
  await page.getByRole('tree').waitFor();
  return page;
}

const action = (callId, method, params = {}) => ({ type: 'before', callId, method, params, startTime: 10 });
const snapshot = (callId, html, extra = {}) => ({ type: 'frame-snapshot', snapshot: {
  callId, html, frameId: 'main', frameUrl: 'https://example.test/a', ...extra,
} });

test('action search, category counts and Show all keep the selected call', async t => {
  const page = await openViewer(t, [
    action('a', 'route'), action('b', 'goto', { url: 'https://example.test/a' }),
    { ...action('c', 'fulfill'), class: 'Route' }, action('d', 'getAttribute', { name: 'checked' }),
    action('e', 'click', { selector: 'button' }),
  ]);
  const titles = page.locator('.action-title');
  assert.equal(await titles.count(), 2);
  assert.ok(await page.getByText('3 hidden').isVisible());
  await page.getByRole('button', { name: 'Filter actions' }).click();
  await page.getByRole('checkbox', { name: 'Getters 1' }).check();
  assert.equal(await titles.count(), 3);
  await page.getByRole('checkbox', { name: 'Network routes 2' }).check();
  assert.equal(await titles.count(), 5);
  const search = page.getByRole('searchbox');
  await search.fill('BUTTON');
  assert.equal(await titles.count(), 1);
  await search.clear();
  await page.getByTitle('Navigate', { exact: false }).dblclick();
  assert.equal(await titles.count(), 1);
  await page.getByRole('button', { name: 'Show all' }).press('Enter');
  assert.equal(await titles.count(), 5);
  assert.match(await page.getByRole('treeitem', { selected: true }).textContent(), /Navigate/);
});

test('call parameters, logs and copy retain null and the full result', async t => {
  const value = 'a'.repeat(1200);
  const page = await openViewer(t, [
    action('a', 'evaluateExpression', { arg: null, isFunction: true }),
    { type: 'log', callId: 'a', time: 12, message: 'running' },
    { type: 'after', callId: 'a', endTime: 14, result: { value } },
  ]);
  const lines = page.locator('.call-line');
  assert.deepEqual((await lines.allTextContents()).slice(0, 5), ['Evaluate', 'start:0ms', 'duration:4ms', 'arg:null', 'isFunction:true']);
  assert.match(await lines.last().textContent(), /…$/);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await lines.last().getByRole('button', { name: 'Copy' }).click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), JSON.stringify(value));
  await page.getByRole('tab', { name: 'Log' }).click();
  assert.equal(await page.getByRole('option').textContent(), '2msrunning');
});

test('snapshot selection follows call, phase, viewport and per-frame node references', async t => {
  const page = await openViewer(t, [
    action('a', 'setContent'),
    snapshot('a', ['HTML', {}, ['BODY', {}, ['B', {}, 'previous']]], { snapshotName: 'before@a' }),
    snapshot('a', ['HTML', {}, ['BODY', {}, 'other frame']], { frameId: 'child', isMainFrame: false }),
    snapshot('a', ['HTML', {}, ['BODY', {}, [[1, 1]], ['I', {}, 'after']]], { phase: 'after', viewport: { width: 390, height: 600 } }),
    action('b', 'click'),
  ]);
  assert.equal(await page.locator('.snapshot-panel').isVisible(), false);
  await page.getByTitle('Set content').click();
  const iframe = page.locator('iframe[name=snapshot]');
  const frame = iframe.contentFrame();
  await frame.locator('i').waitFor();
  assert.equal(await frame.locator('b').textContent(), 'previous');
  assert.deepEqual(await iframe.evaluate(f => [f.clientWidth, f.clientHeight]), [390, 600]);
  assert.equal(await page.locator('.browser-frame-address-bar').textContent(), 'https://example.test/a');
  await page.getByRole('tab', { name: 'Before' }).click();
  await frame.locator('i').waitFor({ state: 'detached' });
  assert.equal(await frame.locator('body').textContent(), 'previous');
});

test('DOM replay preserves styles and live state without running markup or navigating', async t => {
  const css = 'div{color:rgb(1,2,3)}</style><img src=x onerror="bad()">';
  const page = await openViewer(t, [
    action('a', 'setContent'),
    snapshot('a', ['HTML', {}, ['HEAD', {}, ['META', { charset: 'shift-jis' }], ['META', { 'http-equiv': 'refresh', content: '0' }]],
      ['BODY', {}, ['STYLE', {}, css], ['SCRIPT', {}, 'bad()'], ['A', { href: 'https://example.test/', onclick: 'bad()' }, 'link'],
        ['INPUT', { value: 'old', __playwright_value_: 'new' }], ['INPUT', { type: 'checkbox', checked: '', __playwright_checked_: 'false' }],
        ['DIV', { style: 'height:20px;overflow:auto', __playwright_scroll_top_: '40' }, ['P', { style: 'height:150px' }, 'scroll']],
      ]], { doctype: 'foo' }),
  ]);
  const frame = page.frameLocator('iframe[name=snapshot]');
  assert.equal(await frame.locator('style').textContent(), css);
  assert.equal(await frame.locator('img,script,meta[http-equiv],a[onclick],a[href]').count(), 0);
  assert.equal(await frame.locator('meta').getAttribute('charset'), 'utf-8');
  assert.deepEqual(await frame.locator('div').evaluate(el => [el.ownerDocument.doctype.name, el.scrollTop, getComputedStyle(el).color]), ['foo', 40, 'rgb(1, 2, 3)']);
  const input = frame.locator('input').first();
  assert.equal(await input.inputValue(), 'new');
  assert.equal(await input.getAttribute('value'), 'old');
  assert.equal(await frame.locator('input').last().isChecked(), false);
  assert.equal(await frame.locator('body').evaluate(body => {
    const script = document.createElement('script');
    script.textContent = 'document.body.id = "executed"';
    body.append(script);
    return body.id;
  }), '');
});

test('legacy input snapshot links and tagged evaluation values survive archive parsing', async t => {
  const page = await openViewer(t, [
    action('a', 'evaluateExpression', { arg: { value: { o: [{ k: 'x', v: { a: [{ v: 'null' }, { b: false }, { n: 0 }] } }] } } }),
    snapshot('a', ['HTML', {}, ['BODY', {}, 'input state']], { snapshotName: 'legacy-id' }),
    { type: 'input', callId: 'a', inputSnapshot: 'legacy-id' },
    snapshot('a', ['HTML', {}, ['BODY', {}, 'after state']], { phase: 'after' }),
    { type: 'after', callId: 'a', result: { value: { s: 'returned' } }, endTime: 11 },
  ]);
  assert.deepEqual((await page.locator('.call-line').allTextContents()).slice(-2), ['arg:{"x":[null,false,0]}', 'value:"returned"']);
  const frame = page.frameLocator('iframe[name=snapshot]');
  await frame.getByText('input state').waitFor();
  await page.getByRole('tab', { name: 'After', exact: true }).click();
  await frame.getByText('after state').waitFor();
});

test('context metadata and recorded shadow styles, modal and popover state', async t => {
  const page = await openViewer(t, [
    { type: 'context-options', browserName: 'chromium', options: { baseURL: 'https://example.test', viewport: { width: 800, height: 600 } } },
    action('a', 'setContent'),
    snapshot('a', ['HTML', {}, ['BODY', {},
      ['DIV', {}, ['TEMPLATE', { __playwright_shadow_root_: 'open' },
        ['TEMPLATE', { __playwright_style_sheet_: 'span { color: rgb(5, 6, 7) }' }], ['SPAN', {}, 'shadow']]],
      ['DIALOG', { open: '', __playwright_dialog_open_: 'modal' }, 'modal'],
      ['ARTICLE', { popover: 'manual', __playwright_popover_open_: 'true' }, 'visible'],
    ]], { pageId: 'page1' }),
  ]);
  const frame = page.frameLocator('iframe[name=snapshot]');
  assert.equal(await frame.locator('span').evaluate(el => getComputedStyle(el).color), 'rgb(5, 6, 7)');
  assert.ok(await frame.locator('dialog').evaluate(el => el.matches(':modal')));
  assert.ok(await frame.locator('article').evaluate(el => el.matches(':popover-open')));
  await page.getByRole('tab', { name: 'Metadata' }).click();
  assert.deepEqual(await page.locator('.call-line').allTextContents(), [
    'duration:0ms', 'engine:chromium', 'baseURL:https://example.test', 'width:800', 'height:600', 'pages:1', 'actions:1', 'events:0',
  ]);
});

test('report groups span child calls and a sync assertion observes the preceding DOM', async t => {
  const state = (id, phase, text) => snapshot(id, ['HTML', {}, ['BODY', {}, ['B', {}, text]]], { phase });
  const page = await openViewer(t, [
    action('a', 'setContent'), state('a', 'before', 'initial'), state('a', 'after', 'first'),
    action('b', 'click'), state('b', 'before', 'first'), state('b', 'after', 'last'),
    action('c', 'setContent'), state('c', 'after', 'later'),
  ], { status: 'passed', steps: [
    { title: 'Group', steps: [{ title: 'Set content' }, { title: 'Click' }] },
    { title: 'Expect "toBe"' }, { title: 'Set content' },
  ] });
  const frame = page.frameLocator('iframe[name=snapshot]');
  await frame.getByText('later').waitFor();
  await page.getByTitle('Expect "toBe"').click();
  await frame.getByText('last').waitFor();
  await page.getByTitle('Group').click();
  await page.getByRole('button', { name: 'Before' }).click();
  await frame.getByText('initial').waitFor();
  await page.getByRole('button', { name: 'After' }).click();
  await frame.getByText('last').waitFor();
});
