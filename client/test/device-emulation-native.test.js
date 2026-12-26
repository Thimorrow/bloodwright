import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import * as engines from '../index.js';

const { devices } = engines;
const metrics = () => ({
  inner: [innerWidth, innerHeight], screen: [screen.width, screen.height], scale: devicePixelRatio,
});
const pngSize = png => [png.readUInt32BE(16), png.readUInt32BE(20)];

test('devices match the pinned Playwright package', () => {
  const { server } = createRequire(new URL('../../bench/package.json', import.meta.url))('playwright-core/lib/coreBundle');
  assert.deepEqual(devices, server.deviceDescriptors);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = { skip: !process.env[name.toUpperCase()], timeout: 45000 };

  test(name + ' emulates viewport, screen and pixel density per context', options, async t => {
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(req);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><p>Page</p>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    const url = 'http://127.0.0.1:' + server.address().port;
    const other = 'http://localhost:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());

    for (const invalid of [{ viewport: { width: 0, height: 10 } }, { deviceScaleFactor: 0 }, { isMobile: 'yes' },
      { viewport: null, isMobile: true }, { viewport: null, deviceScaleFactor: 2 }])
      await assert.rejects(browser.newContext(invalid), /positive|boolean|null "viewport"/);

    const plain = await browser.newPage();
    assert.deepEqual(plain.viewportSize(), { width: 1280, height: 720 });
    // Like Playwright, Firefox keeps the native screen until a resize or an explicit option.
    const defaults = { inner: [1280, 720], screen: name === 'firefox' ? await plain.evaluate(() => [screen.width, screen.height]) : [1280, 720], scale: 1 };
    assert.deepEqual(await plain.evaluate(metrics), defaults);
    assert.ok(await plain.evaluate(() => outerWidth >= innerWidth && outerHeight >= innerHeight));

    const context = await browser.newContext({
      viewport: { width: 500, height: 400 }, screen: { width: 900, height: 700 }, deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const initial = { inner: [500, 400], screen: [900, 700], scale: 2 };
    assert.deepEqual(await page.evaluate(metrics), initial);
    await page.goto(url);
    assert.deepEqual(await page.evaluate(metrics), initial);
    assert.deepEqual(pngSize(await page.screenshot()), [1000, 800]);
    assert.deepEqual(pngSize(await page.screenshot({ scale: 'css' })), [500, 400]);

    await page.setViewportSize({ width: 640, height: 480 });
    const resized = { inner: [640, 480], screen: [640, 480], scale: 2 };
    assert.deepEqual(await page.evaluate(metrics), resized);
    await page.goto(other);
    assert.deepEqual(await page.evaluate(metrics), resized, 'a new renderer keeps the page size');
    assert.deepEqual(await plain.evaluate(metrics), defaults);

    const second = await context.newPage();
    assert.deepEqual(await second.evaluate(metrics), initial, 'resizing affects one page');

    const popup = async features => {
      const [opened] = await Promise.all([
        second.waitForEvent('popup', { timeout: 5000 }),
        second.evaluate(([target, features]) => { window.open(target, '_blank', features); }, [url, features]),
      ]);
      await opened.waitForLoadState('load', { timeout: 5000 });
      return opened;
    };
    const tab = await popup('');
    assert.deepEqual(tab.viewportSize(), { width: 500, height: 400 });
    assert.deepEqual(await tab.evaluate(metrics), initial);
    if (name !== 'firefox') {
      const sized = await popup('width=420,height=310');
      assert.deepEqual(sized.viewportSize(), { width: 420, height: 310 });
      assert.deepEqual((await sized.evaluate(metrics)).inner, [420, 310]);
    }

    const native = await browser.newPage({ viewport: null });
    assert.equal(native.viewportSize(), null);
  });

  test(name + ' applies a device descriptor before the first document', { ...options, skip: options.skip || name === 'firefox' }, async t => {
    const seen = [];
    const server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><meta name="viewport" content="width=device-width">
        <script>window.first = [innerWidth, screen.height, devicePixelRatio, 'ontouchstart' in window];</script>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const device = devices[name === 'chromium' ? 'Pixel 7' : 'iPhone 14'];
    const page = await browser.newPage(device);
    await page.goto('http://127.0.0.1:' + server.address().port);
    const screen = device.screen ?? device.viewport;
    assert.deepEqual(await page.evaluate(() => window.first),
        [device.viewport.width, screen.height, device.deviceScaleFactor, true]);
    assert.equal(seen[0]['user-agent'], device.userAgent);
    if (name === 'chromium') {
      assert.equal(seen[0]['sec-ch-ua-platform'], '"Android"');
      assert.equal(seen[0]['sec-ch-ua-mobile'], '?1');
    } else {
      await assert.rejects(page.mouse.wheel(0, 10), /Mouse wheel is not supported in mobile WebKit/);
    }
    await page.setViewportSize({ width: 700, height: 300 });
    assert.equal(await page.evaluate(() => window.orientation), 90);
  });
}
