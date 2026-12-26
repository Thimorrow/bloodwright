import assert from 'node:assert/strict';
import bundle from '../../bench/node_modules/playwright-core/lib/utilsBundle.js';
import { errors } from '../index.js';

function checkImage(buffer, width, height, samples) {
  const png = bundle.PNG.sync.read(buffer);
  assert.deepEqual([png.width, png.height], [width, height]);
  for (const [x, y, expected] of samples) {
    const offset = (y * width + x) * 4;
    assert.equal(png.data.toString('hex', offset, offset + 4), expected + 'ff', `pixel at (${x}, ${y})`);
  }
}

export async function checkFrameScreenshots(page) {
  await page.setViewportSize({ width: 320, height: 240 });
  await page.setContent(`<!doctype html><style>html { scrollbar-width:none }</style><body style="margin:0;background:white">
    <div id="top" style="width:30px;height:30px;background:blue"></div>
    <iframe style="position:absolute;left:60px;top:50px;width:180px;height:130px;border:3px solid black;padding:2px"></iframe>`);
  await page.evaluate(() => {
    const outer = document.querySelector('iframe').contentDocument;
    outer.body.innerHTML = '<iframe style="position:absolute;left:13px;top:11px;width:120px;height:80px;border:2px solid black"></iframe>';
    const inner = outer.querySelector('iframe').contentDocument;
    inner.body.innerHTML = `<style>
      div { background: red !important }
      #card { position:absolute; left:12px; top:8px; width:48px; height:26px }
      #secret { position:absolute; left:6px; top:4px; width:10px; height:12px; background:blue }
    </style><div id="card"><span id="secret"></span></div>`;
  });
  const frame = page.frameLocator('iframe').frameLocator('iframe');
  const card = frame.locator('#card');
  const secret = frame.locator('#secret');
  // The card starts at (92, 76) including both borders and the outer padding.
  const original = await page.screenshot();
  checkImage(original, 320, 240, [[20, 15, '0000ff'], [92, 76, 'ff0000'], [100, 82, '0000ff']]);
  const [masked, mainOnly] = await Promise.all([
    page.screenshot({ mask: [secret], maskColor: '#00ff00' }),
    page.screenshot({ mask: [page.locator('#top')] }),
  ]);
  checkImage(masked, 320, 240, [[20, 15, '0000ff'], [97, 80, 'ff0000'], [98, 80, '00ff00'],
    [107, 91, '00ff00'], [108, 92, 'ff0000']]);
  checkImage(mainOnly, 320, 240, [[20, 15, 'ff00ff'], [100, 82, '0000ff']]);
  checkImage(await card.screenshot({ mask: [secret], style: '#card { background: lime !important }' }),
    48, 26, [[0, 0, '00ff00'], [6, 4, 'ff00ff'], [47, 25, '00ff00']]);
  const handle = await card.elementHandle();
  checkImage(await handle.screenshot(), 48, 26, [[0, 0, 'ff0000'], [6, 4, '0000ff'], [47, 25, 'ff0000']]);
  await assert.rejects(handle.screenshot({ timeout: 120, style: 'iframe { visibility:hidden }' }),
    /Timeout 120ms exceeded.*element is not visible/);
  await assert.rejects(page.screenshot({ mask: [secret, page.locator('[')], style: '#card { opacity:0.7 }' }),
    /selector|unexpected token/i);
  assert.deepEqual(await page.screenshot(), original);

  await page.evaluate(() => document.querySelector('iframe').style.top = '450px');
  checkImage(await page.screenshot({ fullPage: true, mask: [secret] }), 320, 590,
    [[92, 476, 'ff0000'], [100, 482, 'ff00ff']]);
  checkImage(await handle.screenshot({ mask: [secret] }), 48, 26, [[6, 4, 'ff00ff'], [47, 25, 'ff0000']]);
}

export async function checkElementScreenshotWaits(page) {
  await page.setContent('<div style="height:0;width:40px;background:blue"></div>');
  const handle = await page.$('div');
  await assert.rejects(handle.screenshot({ timeout: NaN }), /finite screenshot.timeout/);
  await assert.rejects(handle.screenshot({ timeout: 120, style: 'body { background: red }' }), error => {
    assert.ok(error instanceof errors.TimeoutError);
    assert.match(error.message, /Timeout 120ms exceeded.*element is not visible/);
    return true;
  });
  assert.equal(await page.evaluate(() => document.querySelectorAll('style').length), 0);
  await page.evaluate(() => {
    const div = document.querySelector('div');
    div.style.height = '16px';
    let frames = 0;
    function move() {
      div.style.width = ++frames < 12 ? (40 + frames / 4) + 'px' : '55px';
      if (frames < 12) requestAnimationFrame(move);
    }
    requestAnimationFrame(move);
  });
  // With no emulated viewport, device pixels depend on the host display.
  const dpr = await page.evaluate(() => devicePixelRatio);
  const width = Math.round(55 * dpr), height = Math.round(16 * dpr);
  checkImage(await handle.screenshot({ timeout: 3000 }), width, height,
    [[0, 0, '0000ff'], [width - 1, height - 1, '0000ff']]);
  checkImage(await handle.screenshot({ scale: 'css' }), 55, 16, [[0, 0, '0000ff'], [54, 15, '0000ff']]);
}
