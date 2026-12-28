import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installCapture } from '../capture.js';
import * as engines from '../index.js';

function makeMockPage(handler) {
  const calls = [];
  const page = {};
  const request = async (method, selector = '', value = '') => {
    calls.push([method, selector, value]);
    return handler ? handler(method, selector, value, calls) : '';
  };
  installCapture(page, request);
  return { page, calls };
}

test('installCapture preserves legacy screenshot({path}) for simple PNG paths', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-capture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'legacy.png');
  const { page, calls } = makeMockPage((method, selector, value) => {
    if (method === 'screenshot') {
      writeFileSync(value, Buffer.from([137, 80, 78, 71]));
      return '';
    }
    return Buffer.from('capture-bytes').toString('base64');
  });

  const legacy = await page.screenshot({ path });
  assert.deepEqual(legacy, Buffer.from([137, 80, 78, 71]));
  assert.deepEqual(calls, [['screenshot', '', path]]);

  const buf = await page.screenshot();
  assert.deepEqual(buf, Buffer.from('capture-bytes'));
  assert.deepEqual(calls.at(-1), ['capture.screenshot', '', '{}']);

  const jpgPath = join(dir, 'shot.jpg');
  await page.screenshot({ path: jpgPath });
  assert.deepEqual(calls.at(-1), ['capture.screenshot', '', JSON.stringify({ path: jpgPath })]);

  await page.screenshot({ path, fullPage: true });
  assert.deepEqual(calls.at(-1), ['capture.screenshot', '', JSON.stringify({ path, fullPage: true })]);
});

test('installCapture encodes screenshot, locator screenshot, mask, and rejects invalid options', async () => {
  const b64 = Buffer.from([1, 2, 3, 4]).toString('base64');
  const { page, calls } = makeMockPage(() => b64);
  const samePageLocator = { _selector: '.secret', page: () => page };
  const otherPageLocator = { _selector: '.other', page: () => ({}) };

  const shot = await page.screenshot({
    type: 'jpeg',
    quality: 75,
    clip: { x: 1, y: 2, width: 30, height: 40 },
    mask: [samePageLocator],
    maskColor: '#123456',
  });
  assert.deepEqual(shot, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(calls.at(-1), [
    'capture.screenshot',
    '',
    JSON.stringify({
      type: 'jpeg',
      quality: 75,
      clip: { x: 1, y: 2, width: 30, height: 40 },
      mask: ['.secret'],
      maskColor: '#123456',
    }),
  ]);

  const locShot = await page._locatorScreenshot('#card', { animations: 'disabled', caret: 'initial' });
  assert.deepEqual(locShot, Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(calls.at(-1), [
    'capture.screenshot',
    '#card',
    JSON.stringify({ animations: 'disabled', caret: 'initial' }),
  ]);

  await assert.rejects(page.screenshot({ mask: [otherPageLocator] }), /same page/);
  await assert.rejects(page.screenshot({ path: 'bad.gif' }), /unsupported screenshot/);
  await assert.rejects(page.screenshot({ unknownOption: 1 }), /Unsupported screenshot option/);
  await assert.rejects(page._locatorScreenshot('', {}), /non-empty selector/);
  await assert.rejects(page._locatorScreenshot('#card', { fullPage: true }), /element screenshots/);
  await assert.rejects(page._locatorScreenshot('#card', { clip: { x: 0, y: 0, width: 1, height: 1 } }), /element screenshots/);
});

test('installCapture handles pdf, viewportSize caching/rollback, and emulateMedia merging/rollback', async () => {
  let failNext = false;
  const pdfB64 = Buffer.from('%PDF-1.4').toString('base64');
  const { page, calls } = makeMockPage((method) => {
    if (failNext) {
      failNext = false;
      throw new Error('driver failed');
    }
    if (method === 'capture.pdf') return pdfB64;
    return '';
  });

  const pdf = await page.pdf({ format: 'A4', landscape: true, margin: { top: '10mm' } });
  assert.equal(pdf.toString('utf8'), '%PDF-1.4');
  assert.equal(calls.at(-1)[0], 'capture.pdf');
  assert.equal(calls.at(-1)[1], '');
  assert.deepEqual(JSON.parse(calls.at(-1)[2]), { format: 'A4', landscape: true, margin: { top: '10mm' } });
  await assert.rejects(page.pdf({ bogus: true }), /Unsupported pdf option/);

  assert.equal(page.viewportSize(), null);
  await page.setViewportSize({ width: 800, height: 600 });
  const vp = page.viewportSize();
  assert.deepEqual(vp, { width: 800, height: 600 });
  vp.width = 1;
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  assert.deepEqual(calls.at(-1), ['capture.setViewportSize', '', JSON.stringify({ width: 800, height: 600 })]);

  failNext = true;
  await assert.rejects(page.setViewportSize({ width: 1200, height: 900 }), /driver failed/);
  assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
  await assert.rejects(page.setViewportSize({ width: 0, height: 600 }), /positive integer/);
  await assert.rejects(page.setViewportSize({ width: 100.5, height: 600 }), /positive integer/);

  await page.emulateMedia({ colorScheme: 'dark' });
  assert.deepEqual(calls.at(-1), [
    'capture.emulateMedia',
    '',
    JSON.stringify({ media: null, colorScheme: 'dark', reducedMotion: null, forcedColors: null, contrast: null }),
  ]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(calls.at(-1), [
    'capture.emulateMedia',
    '',
    JSON.stringify({ media: null, colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: null, contrast: null }),
  ]);
  failNext = true;
  await assert.rejects(page.emulateMedia({ media: 'print' }), /driver failed/);
  await page.emulateMedia({ colorScheme: null });
  assert.deepEqual(calls.at(-1), [
    'capture.emulateMedia',
    '',
    JSON.stringify({ media: null, colorScheme: null, reducedMotion: 'reduce', forcedColors: null, contrast: null }),
  ]);
  await assert.rejects(page.emulateMedia({ invalid: 'x' }), /Unsupported emulateMedia option/);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' context viewport is applied to each page and can be disabled', {
    skip: !process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const defaults = await browser.newPage();
    assert.deepEqual(defaults.viewportSize(), {width:1280, height:720});
    assert.deepEqual(await defaults.evaluate(() => [innerWidth, innerHeight]), [1280, 720]);
    await assert.rejects(browser.newContext({viewport:{width:0, height:10}}), /positive integer/);
    const context = await browser.newContext({viewport:{width:475, height:390}});
    const page = await context.newPage();
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [475, 390]);
    await page.setViewportSize({width:490, height:400});
    assert.deepEqual((await context.newPage()).viewportSize(), {width:475, height:390});
    assert.equal((await browser.newPage({viewport:null})).viewportSize(), null);
  });

  test(`${name} capture integration (screenshot, locator screenshot, viewport, emulateMedia, pdf)`, {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-capture-native-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();
      if (typeof page.setViewportSize !== 'function') {
        t.skip('driver/index capture hooks not wired yet');
        return;
      }
      await page.setContent(`<!doctype html>
        <style>
          body { margin: 0; }
          #target { width: 120px; height: 80px; background: #1e88e5; }
          #secret { width: 40px; height: 20px; background: #111; }
          #tall { height: 1200px; }
        </style>
        <div id="target">Target</div><div id="secret">Secret</div><div id="tall"></div>`);

      await page.setViewportSize({ width: 920, height: 520 });
      assert.deepEqual(page.viewportSize(), { width: 920, height: 520 });
      assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight]), [920, 520]);

      const png = await page.screenshot();
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      const legacyPath = join(dir, 'legacy.png');
      const legacy = await page.screenshot({ path: legacyPath });
      assert.deepEqual(legacy, readFileSync(legacyPath));

      const jpgPath = join(dir, 'nested/shot.jpg');
      const jpg = await page.screenshot({ path: jpgPath, quality: 70 });
      assert.equal(jpg[0], 0xff);
      assert.equal(jpg[1], 0xd8);
      assert.deepEqual(jpg, readFileSync(jpgPath));

      const full = await page.screenshot({ fullPage: true, mask: [page.locator('#secret')] });
      assert.equal(full.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      const elShot = await page._locatorScreenshot('#target', { animations: 'disabled' });
      assert.equal(elShot.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

      await page.emulateMedia({ media: 'print', colorScheme: 'dark', reducedMotion: 'reduce' });
      assert.deepEqual(
        await page.evaluate(() => [
          matchMedia('print').matches,
          matchMedia('(prefers-color-scheme: dark)').matches,
          matchMedia('(prefers-reduced-motion: reduce)').matches,
        ]),
        // Firefox always uses light colors when printing. Verified with the
        // same build under Playwright 1.66.1, including the reset below.
        [true, name !== 'firefox', true]
      );
      await page.emulateMedia({ media: null });
      assert.equal(await page.evaluate(() => matchMedia('print').matches), false);
      assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);

      if (name === 'chromium') {
        const pdfPath = join(dir, 'docs/page.pdf');
        const pdf = await page.pdf({ path: pdfPath, format: 'A4', printBackground: true });
        assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
        assert.deepEqual(pdf, readFileSync(pdfPath));
      } else {
        await assert.rejects(page.pdf(), /Chromium/);
      }

      const { checkFrameScreenshots, checkElementScreenshotWaits } = await import('./capture-frames.js');
      await t.test('masks and crops in nested frames, then restores the document', async () => {
        await checkFrameScreenshots(await browser.newPage());
      });
      await t.test('waits for a visible and stable element and cleans up on timeout', async () => {
        await checkElementScreenshotWaits(await browser.newPage());
      });
    } finally {
      await browser.close();
    }
  });
}

test('webkit preserves desktop media settings when a navigation swaps renderers', {
  skip: !process.env.WEBKIT, timeout: 30000,
}, async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin' });
    res.end('<!doctype html><title>New renderer</title>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await engines.webkit.launch();
  try {
    const page = await browser.newPage();
    const media = () => page.evaluate(() => [
      '(hover: hover)', '(pointer: fine)', '(prefers-color-scheme: light)',
      '(prefers-reduced-motion: reduce)', '(forced-colors: active)',
    ].map(q => matchMedia(q).matches));
    assert.deepEqual(await media(), [true, true, true, false, false]);
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
    await page.goto('http://127.0.0.1:' + server.address().port);
    assert.deepEqual(await media(), [true, true, false, true, true]);
    await page.emulateMedia({ colorScheme: null, reducedMotion: null, forcedColors: null });
    assert.deepEqual(await media(), [true, true, true, false, false]);
  } finally { await browser.close(); }
});

test('the Windows WebKit viewport minimum is checked before updating the page', async () => {
  const calls = [];
  const page = {_context:{_browser:{_headed:true, browserType:() => ({name:() => 'webkit'})}}};
  installCapture(page, async (...args) => { calls.push(args); }, {width:400, height:300});
  if (process.platform === 'win32') {
    for (const size of [{width:249, height:240}, {width:250, height:239}])
      await assert.rejects(page.setViewportSize(size), /minimal viewport of 250x240/);
    assert.deepEqual(page.viewportSize(), {width:400, height:300});
    assert.equal(calls.length, 0);
  }
  await page.setViewportSize({width:250, height:240});
  assert.deepEqual(page.viewportSize(), {width:250, height:240});
  page._context._browser._headed = false;
  await page.setViewportSize({width:100, height:100});
  assert.equal(calls.length, 2);
});
