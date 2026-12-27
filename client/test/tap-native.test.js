import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, firefox, webkit, errors } from '../index.js';

const buttonPage = `<!doctype html><style>
  body { margin: 0 }
  button { width: 120px; height: 80px; border: 6px solid black }
</style><button id="target">Tap me</button>`;

async function observeTap(page) {
  await page.evaluate(() => {
    window.taps = [];
    for (const type of ['pointerdown', 'touchstart', 'touchend', 'click']) {
      document.addEventListener(type, event => {
        const point = type === 'touchstart' ? event.touches[0] : event;
        window.taps.push({
          type, id: event.target.id, trusted: event.isTrusted, alt: event.altKey,
          x: point?.clientX, y: point?.clientY, pointer: event.pointerType,
        });
      });
    }
  });
}

for (const type of [chromium, firefox, webkit]) {
  test(type.name() + ' native selector taps', { skip: !process.env[type.name().toUpperCase()], timeout: 30000 }, async t => {
    const browser = await type.launch();
    try {
      const context = await browser.newContext({ hasTouch: true });
      const page = await context.newPage();

      await t.test('all three entry points use trusted touch at the requested position', async () => {
        const methods = [
          options => page.tap('#target', options),
          options => page.locator('#target').tap(options),
          async options => {
            const handle = await page.$('#target');
            try { await handle.tap(options); }
            finally { await handle.dispose(); }
          },
        ];
        await page.setContent(buttonPage);
        await observeTap(page);
        for (const tap of methods) {
          await tap({ trial: true });
          assert.deepEqual(await page.evaluate(() => window.taps), []);
          await tap({ position: { x: 11, y: 15 }, modifiers: ['Alt'] });
          const events = await page.evaluate(() => window.taps.splice(0));
          assert.deepEqual(events.map(event => [event.type, event.id, event.trusted, event.alt]), [
            ['pointerdown', 'target', true, true], ['touchstart', 'target', true, true],
            ['touchend', 'target', true, true],
            // Windows WebKit drops Alt only on the synthesized click, as in Playwright 1.66.1.
            ['click', 'target', true, !(type === webkit && process.platform === 'win32')],
          ]);
          assert.equal(events[0].pointer, 'touch');
          assert.deepEqual([events[1].x, events[1].y], [17, 21]);
        }
        await page.tap('#target');
        assert.equal(await page.evaluate(() => window.taps.find(event => event.type === 'touchstart').alt), false);
      });

      await t.test('waits for a handle to become visible and enabled, and rejects detached handles', async () => {
        await page.setContent(buttonPage.replace('id="target"', 'id="target" disabled hidden'));
        await observeTap(page);
        const handle = await page.$('#target');
        await assert.rejects(() => handle.tap({ trial: true, timeout: 150 }), errors.TimeoutError);
        await handle.evaluate(button => { button.hidden = false; });
        await assert.rejects(() => page.locator('#target').tap({ timeout: 150 }), error =>
          error instanceof errors.TimeoutError && error.message.includes('enabled'));
        assert.deepEqual(await page.evaluate(() => window.taps), []);
        const tapping = handle.tap({ timeout: 0 });
        await handle.evaluate(button => { button.disabled = false; });
        await tapping;
        assert.equal(await page.evaluate(() => window.taps.filter(event => event.type === 'click').length), 1);
        await handle.evaluate(button => { button.replaceWith(button.cloneNode(true)); });
        await assert.rejects(() => handle.tap(), /not attached|detached/);
        await handle.dispose();
      });

      await t.test('honors strict locators, hit testing, and native touch cancellation', async () => {
        await page.setContent(buttonPage + '<button id="other">Other</button>');
        await observeTap(page);
        await assert.rejects(() => page.locator('button').tap(), /strict mode violation/i);
        await page.tap('button');
        assert.equal(await page.evaluate(() => window.taps.find(event => event.type === 'click').id), 'target');
        await page.evaluate(() => {
          window.taps.length = 0;
          const cover = document.createElement('div');
          cover.id = 'cover';
          cover.style.cssText = 'position:fixed;inset:0';
          document.body.append(cover);
        });
        await assert.rejects(() => page.tap('#target', { timeout: 150 }), error =>
          error instanceof errors.TimeoutError && error.message.includes('covered'));
        assert.deepEqual(await page.evaluate(() => window.taps), []);
        await page.evaluate(() => {
          document.querySelector('#cover').remove();
          document.addEventListener('touchstart', event => event.preventDefault(), { once: true, passive: false });
        });
        await page.tap('#target');
        assert.deepEqual(await page.evaluate(() => window.taps.map(event => [event.type, event.trusted])),
          [['pointerdown', true], ['touchstart', true], ['touchend', true]]);
      });

      await t.test('applies touch to each page in the context and leaves desktop contexts separate', async () => {
        const second = await context.newPage();
        const desktop = await browser.newPage({ hasTouch: false });
        try {
          await Promise.all([second.setContent(buttonPage), desktop.setContent(buttonPage)]);
          await observeTap(second);
          await assert.rejects(() => desktop.tap('#target'), /hasTouch/);
          assert.equal(await second.evaluate(() => matchMedia('(pointer:coarse)').matches), true);
          assert.equal(await desktop.evaluate(() => matchMedia('(pointer:coarse)').matches), false);
          if (type === chromium) {
            assert.equal(await second.evaluate(() => navigator.maxTouchPoints), 1);
            assert.equal(await desktop.evaluate(() => navigator.maxTouchPoints), 0);
          }
          await second.tap('#target');
          assert.equal(await second.evaluate(() => window.taps.find(event => event.type === 'touchstart').trusted), true);
        } finally {
          await desktop.close();
          await second.close();
        }
      });

      await t.test('taps inside a same-origin frame', async () => {
        await page.setContent('<iframe style="margin:30px;border:8px solid" srcdoc="' +
          buttonPage.replaceAll('"', '&quot;') + '"></iframe>');
        const target = page.frameLocator('iframe').locator('#target');
        await target.evaluate(button => {
          button.addEventListener('touchstart', event => {
            button.dataset.point = JSON.stringify([event.touches[0].clientX, event.touches[0].clientY, event.isTrusted]);
          });
        });
        await target.tap({ position: { x: 11, y: 15 } });
        assert.equal(await target.getAttribute('data-point'), '[17,21,true]');
      });

      await t.test('returns while a navigation from the tap is awaiting its response', async () => {
        const pending = Promise.withResolvers();
        const server = createServer((request, response) => {
          if (request.url === '/pending') {
            pending.resolve();
          } else {
            response.setHeader('content-type', 'text/html');
            response.end('<a href="/pending">Next page</a>');
          }
        });
        server.listen(0, '127.0.0.1');
        let timer;
        try {
          await once(server, 'listening');
          await page.goto('http://127.0.0.1:' + server.address().port);
          assert.equal(await page.evaluate(() => matchMedia('(pointer:coarse)').matches), true);
          timer = setTimeout(() => pending.reject(new Error('The tap did not start its navigation')), 3000);
          await Promise.all([page.locator('a').tap({ timeout: 2000 }), pending.promise]);
        } finally {
          clearTimeout(timer);
          await new Promise(resolve => {
            server.close(resolve);
            server.closeAllConnections();
          });
        }
      });
    } finally {
      await browser.close();
    }
  });
}
