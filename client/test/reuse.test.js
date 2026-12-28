import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from '../index.js';
import { reusableContextHash } from '../reuse.js';

async function withServer(routes, fn) {
  const server = createServer((req, res) => {
    const handler = routes[req.url];
    if (handler) return handler(req, res);
    res.statusCode = 404;
    res.end('not found');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  try {
    await fn({ server, origin, port });
  } finally {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  }
}

async function withLaunchScenario(fn) {
  const browser = await chromium.launch();
  let context;
  async function reusedContext(options = {}) {
    if (context)
      await browser._disconnectFromReusedContext('reusedContext');
    const defaults = {};
    await chromium._instrumentation.runBeforeCreateBrowserContext(defaults);
    context = await browser._newContextForReuse({ ...defaults, ...options });
    return context;
  }
  try {
    await fn({ browser, reusedContext });
  } finally {
    await browser.close();
  }
}

function attachWebSocketServer(server) {
  const sockets = new Set();
  const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const sendText = (socket, text) => {
    const payload = Buffer.from(text);
    const header = Buffer.from([0x81, payload.length]);
    socket.write(Buffer.concat([header, payload]));
  };
  let onConnection = () => {};
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    onConnection({
      url: req.url,
      send: text => sendText(socket, text),
      close: () => socket.end(),
    });
  });
  return {
    waitForConnection: () => new Promise(resolve => { onConnection = resolve; }),
    closeAll: () => { for (const s of sockets) s.destroy(); sockets.clear(); },
  };
}

test('reusableContextHash ignores reusable options and separates incompatible ones', () => {
  assert.equal(
    reusableContextHash({ viewport: { width: 800, height: 600 }, colorScheme: 'dark', userAgent: 'A' }),
    reusableContextHash({ viewport: { width: 600, height: 800 }, colorScheme: 'light', userAgent: 'B', reducedMotion: 'reduce', forcedColors: 'active', contrast: 'more', testIdAttributeName: 'data-id', screen: { width: 100, height: 100 } })
  );
  assert.equal(
    reusableContextHash({ offline: false, ignoreHTTPSErrors: false, locale: 'en-US' }),
    reusableContextHash({})
  );
  assert.equal(
    reusableContextHash({ extraHTTPHeaders: { a: '1', b: '2' } }),
    reusableContextHash({ extraHTTPHeaders: { b: '2', a: '1' } })
  );
  assert.notEqual(reusableContextHash({ offline: true }), reusableContextHash({ offline: false }));
  assert.notEqual(reusableContextHash({ locale: 'de-DE' }), reusableContextHash({ locale: 'en-US' }));
  assert.notEqual(reusableContextHash({ viewport: null }), reusableContextHash({ viewport: { width: 800, height: 600 } }));
  assert.notEqual(reusableContextHash({ ignoreHTTPSErrors: true }), reusableContextHash({}));
});

test('instrumentation hooks run around reused context lifecycle', async () => {
  const events = [];
  const listener = {
    async runBeforeCreateBrowserContext(options) {
      events.push('beforeCreate');
      options.colorScheme ??= 'dark';
    },
    async runAfterCreateBrowserContext() {
      events.push('afterCreate');
    },
    async runBeforeCloseBrowserContext() {
      events.push('beforeClose');
    },
  };
  chromium._instrumentation.addListener(listener);
  try {
    await withLaunchScenario(async ({ reusedContext }) => {
      const ctx1 = await reusedContext();
      const page1 = await ctx1.newPage();
      assert.equal(await page1.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
      const ctx2 = await reusedContext();
      assert.equal(ctx2, ctx1);
    });
    assert.deepEqual(events, ['beforeCreate', 'beforeCreate', 'afterCreate', 'beforeClose', 'beforeCreate', 'beforeCreate', 'afterCreate']);
  } finally {
    chromium._instrumentation.removeListener(listener);
  }
});

test('re-creates context on option mismatch and closes extra pages on reuse', async () => {
  await withLaunchScenario(async ({ reusedContext }) => {
    const ctx1 = await reusedContext({ locale: 'en-US' });
    const p1 = await ctx1.newPage();
    const p2 = await ctx1.newPage();
    await p1.setContent('<h1>first</h1>');
    await p2.setContent('<h1>second</h1>');
    assert.equal(ctx1.pages().length, 2);

    const ctx2 = await reusedContext({ locale: 'en-US' });
    assert.equal(ctx2, ctx1);
    assert.equal(ctx2.pages().length, 1);
    assert.equal(p2.isClosed(), true);
    assert.equal(ctx2.pages()[0], p1);
    assert.equal(p1.url(), 'about:blank');

    const ctx3 = await reusedContext({ offline: true, locale: 'en-US' });
    assert.notEqual(ctx3, ctx1);
    assert.equal(ctx1.isClosed(), true);
    assert.equal(ctx3.pages().length, 0);
  });
});

test('clears cookies, localStorage, routes, initScripts, and re-adds bindings after reset', async () => {
  await withServer({
    '/page.html': (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<title>real</title><h1>hello</h1>');
    },
  }, async ({ origin }) => {
    await withLaunchScenario(async ({ reusedContext }) => {
      let ctx = await reusedContext();
      await ctx.exposeFunction('add', (a, b) => a - b);
      await ctx.addInitScript(() => { window.__initMarker = 'from-run-1'; });
      await ctx.route('**/page.html', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>mocked</title>' }));
      await ctx.addCookies([{ name: 'session', value: 'abc', url: origin }]);

      let page = await ctx.newPage();
      await page.exposeFunction('pageOnly', () => 'old');
      await page.goto(`${origin}/page.html`);
      assert.equal(await page.title(), 'mocked');
      assert.equal(await page.evaluate(() => window.__initMarker), 'from-run-1');
      assert.equal(await page.evaluate('add(7, 6)'), 1);
      assert.equal(await page.evaluate('pageOnly()'), 'old');
      await page.evaluate(() => localStorage.setItem('k', 'v'));

      ctx = await reusedContext();
      await ctx.exposeFunction('add', (a, b) => a + b);
      page = ctx.pages()[0];
      assert.equal(await page.evaluate('add(5, 6)'), 11);
      await page.goto(`${origin}/page.html`);
      assert.equal(await page.title(), 'real');
      assert.equal(await page.evaluate(() => window.__initMarker), undefined);
      assert.equal(await page.evaluate(() => localStorage.getItem('k')), null);
      assert.equal(await page.evaluate(() => typeof window.pageOnly), 'undefined');
      assert.deepEqual(await ctx.cookies(), []);
      assert.equal(await page.evaluate('add(5, 6)'), 11);
    });
  });
});

test('ignores binding called from beforeunload during reset', async () => {
  await withLaunchScenario(async ({ reusedContext }) => {
    let called = false;
    let ctx = await reusedContext();
    await ctx.exposeFunction('binding', () => { called = true; });
    let page = await ctx.newPage();
    await page.evaluate(() => {
      window.addEventListener('beforeunload', () => window.binding());
    });

    ctx = await reusedContext();
    page = ctx.pages()[0];
    await page.setContent('hello');
    assert.equal(called, false);
  });
});

test('clears HTTP cache across reuse', async () => {
  const counts = new Map();
  const bump = url => {
    const n = counts.get(url) || 0;
    counts.set(url, n + 1);
    return n;
  };
  await withServer({
    '/page.html': (req, res) => {
      const n = bump(req.url);
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Cache-Control', 'max-age=3600');
      res.end(`<title>Count: ${n}</title><link rel="stylesheet" href="/style.css"><script>fetch('/data.json')</script>`);
    },
    '/style.css': (req, res) => {
      bump(req.url);
      res.setHeader('Content-Type', 'text/css');
      res.setHeader('Cache-Control', 'max-age=3600');
      res.end('body { color: black; }');
    },
    '/data.json': (req, res) => {
      bump(req.url);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'max-age=3600');
      res.end('{"ok":true}');
    },
  }, async ({ origin }) => {
    await withLaunchScenario(async ({ reusedContext }) => {
      let ctx = await reusedContext();
      let page = await ctx.newPage();
      await Promise.all([
        page.waitForResponse(`${origin}/data.json`),
        page.goto(`${origin}/page.html`),
      ]);
      assert.equal(await page.title(), 'Count: 0');
      assert.equal(counts.get('/page.html'), 1);
      assert.equal(counts.get('/style.css'), 1);
      assert.equal(counts.get('/data.json'), 1);

      ctx = await reusedContext();
      page = ctx.pages()[0];
      await Promise.all([
        page.waitForResponse(`${origin}/data.json`),
        page.goto(`${origin}/page.html`),
      ]);
      assert.equal(await page.title(), 'Count: 1');
      assert.equal(counts.get('/page.html'), 2);
      assert.equal(counts.get('/style.css'), 2);
      assert.equal(counts.get('/data.json'), 2);
    });
  });
});

test('resets active service worker and hanging importScripts service worker', async () => {
  await withServer({
    '/page.html': (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<title>Page Title</title><script>navigator.serviceWorker.register('/sw.js');window.activationPromise = new Promise(r => navigator.serviceWorker.oncontrollerchange = r);</script>`);
    },
    '/sw.js': (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(`
        self.addEventListener('fetch', event => {
          event.respondWith(new Response('<title>Wrong Title</title>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
        });
        self.addEventListener('activate', event => event.waitUntil(clients.claim()));
      `);
    },
    '/hang-page.html': (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<title>Hang Page Title</title><script>navigator.serviceWorker.register('/hang-sw.js');</script>`);
    },
    '/hang-sw.js': (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript');
      res.end(`
        importScripts('/helper.js');
        self.addEventListener('fetch', event => {
          event.respondWith(new Response('<title>Wrong Title</title>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
        });
        self.addEventListener('activate', event => event.waitUntil(clients.claim()));
      `);
    },
    '/helper.js': (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Content-Length', '1000');
      res.end('1');
    },
  }, async ({ origin }) => {
    await withLaunchScenario(async ({ reusedContext }) => {
      let ctx = await reusedContext();
      let page = await ctx.newPage();
      await page.goto(`${origin}/page.html`);
      assert.equal(await page.title(), 'Page Title');
      await page.evaluate(() => window.activationPromise);

      ctx = await reusedContext();
      page = ctx.pages()[0];
      await page.goto(`${origin}/page.html`);
      assert.equal(await page.title(), 'Page Title');

      // The reload registered /sw.js again, so it may already control this origin.
      ctx = await reusedContext();
      page = ctx.pages()[0];
      await page.goto(`${origin}/hang-page.html`);
      assert.equal(await page.title(), 'Hang Page Title');

      ctx = await reusedContext();
      page = ctx.pages()[0];
      await page.goto(`${origin}/hang-page.html`);
      assert.equal(await page.title(), 'Hang Page Title');
    });
  });
});

test('resets mouse position, tracing, and clock emulation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-reuse-'));
  try {
    await withLaunchScenario(async ({ reusedContext }) => {
      const content = `
        <style>div { height: 30px; background: blue; } div:hover { background: red; } html, body { margin: 0; padding: 0; }</style>
        <div id="filler">filler</div><div id="one">one</div><div id="two">two</div>
      `;
      let ctx = await reusedContext();
      await ctx.tracing.start();
      let page = await ctx.newPage();
      await page.setContent(content);
      await page.mouse.move(10, 75);
      const beforeHover = await page.locator('#two').evaluate(el => getComputedStyle(el).backgroundColor);
      assert.equal(beforeHover, 'rgb(255, 0, 0)');
      await page.clock.setFixedTime(new Date('2020-01-01T00:00:00.000Z'));
      assert.equal(await page.evaluate('new Date().toISOString()'), '2020-01-01T00:00:00.000Z');

      ctx = await reusedContext();
      page = ctx.pages()[0];
      await page.setContent(content);
      const afterHover = await page.locator('#two').evaluate(el => getComputedStyle(el).backgroundColor);
      assert.equal(afterHover, 'rgb(0, 0, 255)');

      const traceErr = await ctx.tracing.stopChunk({ path: join(dir, 'trace.zip') }).catch(e => e);
      assert.match(traceErr.message, /Must start tracing before stopping/);

      // Without reinstalling clock, Date should be back to current year (> 2020).
      const realYear = await page.evaluate('new Date().getUTCFullYear()');
      assert.ok(realYear > 2020, `expected real year > 2020, got ${realYear}`);

      // Reinstalling clock on reused context works.
      await page.clock.setFixedTime(new Date('2020-01-01T00:00:00Z'));
      assert.equal(await page.evaluate('new Date().toISOString()'), '2020-01-01T00:00:00.000Z');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('continues issuing events after closing reused page, resets routeWebSocket, and updates viewport/media', async () => {
  await withServer({
    '/one-style.html': (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<link rel="stylesheet" href="/one-style.css"><div>styled</div>');
    },
    '/one-style.css': (_req, res) => {
      res.setHeader('Content-Type', 'text/css');
      res.end('body { background: white; }');
    },
    '/empty.html': (_req, res) => {
      res.setHeader('Content-Type', 'text/html');
      res.end('<html></html>');
    },
  }, async ({ server, origin, port }) => {
    const wss = attachWebSocketServer(server);
    try {
      await withLaunchScenario(async ({ reusedContext }) => {
        // BC-081: close page after navigating to HTTP origin, then expect events on next context.pages()[0].
        let ctx = await reusedContext();
        let page = await ctx.newPage();
        await Promise.all([
          page.waitForRequest(`${origin}/one-style.css`),
          page.goto(`${origin}/one-style.html`),
        ]);
        await page.close();

        ctx = await reusedContext();
        page = ctx.pages()[0];
        assert.ok(page, 'expected page recreated during storage reset');
        await Promise.all([
          page.waitForRequest(`${origin}/one-style.css`, { timeout: 10000 }),
          page.goto(`${origin}/one-style.html`),
        ]);

        // BC-082: routeWebSocket before and after reuse.
        async function setupWS(p, suffix) {
          await p.routeWebSocket(/ws1/, ws => {
            ws.onMessage(() => ws.send('page-mock-' + suffix));
          });
          await p.context().routeWebSocket(/.*/, ws => {
            const srv = ws.connectToServer();
            ws.onMessage(() => ws.send('context-mock-' + suffix));
            srv.onMessage(message => ws.send(message));
          });
          await p.goto(`${origin}/empty.html`);
          await p.evaluate(host => {
            window.log = [];
            window.ws1 = new WebSocket(`ws://${host}/ws1`);
            window.ws1.addEventListener('message', e => window.log.push(`ws1:${e.data}`));
            window.ws = new WebSocket(`ws://${host}/ws`);
            window.ws.addEventListener('message', e => window.log.push(`ws:${e.data}`));
          }, `127.0.0.1:${port}`);
        }
        const waitLog = async (p, expected) => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const actual = await p.evaluate(() => window.log);
            if (JSON.stringify(actual) === JSON.stringify(expected)) return;
            await new Promise(r => setTimeout(r, 25));
          }
          assert.deepEqual(await p.evaluate(() => window.log), expected);
        };

        const ws1Promise = wss.waitForConnection();
        await setupWS(page, 'before');
        const ws1 = await ws1Promise;
        await page.evaluate(() => window.ws1.send('request'));
        await waitLog(page, ['ws1:page-mock-before']);
        await page.evaluate(() => window.ws.send('request'));
        await waitLog(page, ['ws1:page-mock-before', 'ws:context-mock-before']);
        ws1.send('hi');
        await waitLog(page, ['ws1:page-mock-before', 'ws:context-mock-before', 'ws:hi']);

        ctx = await reusedContext();
        page = ctx.pages()[0];
        const ws2Promise = wss.waitForConnection();
        await setupWS(page, 'after');
        const ws2 = await ws2Promise;
        await page.evaluate(() => window.ws1.send('request'));
        await waitLog(page, ['ws1:page-mock-after']);
        await page.evaluate(() => window.ws.send('request'));
        await waitLog(page, ['ws1:page-mock-after', 'ws:context-mock-after']);
        ws2.send('hello');
        await waitLog(page, ['ws1:page-mock-after', 'ws:context-mock-after', 'ws:hello']);

        // BC-083: update viewport and media even after closing page.
        await page.close();
        ctx = await reusedContext({ viewport: { width: 800, height: 600 }, colorScheme: 'dark' });
        page = await ctx.newPage();
        assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches), true);
        assert.deepEqual(page.viewportSize(), { width: 800, height: 600 });
        await page.close();

        ctx = await reusedContext({ viewport: { width: 600, height: 800 }, colorScheme: 'light' });
        page = await ctx.newPage();
        assert.equal(await page.evaluate(() => matchMedia('(prefers-color-scheme: light)').matches), true);
        assert.deepEqual(page.viewportSize(), { width: 600, height: 800 });
      });
    } finally {
      wss.closeAll();
    }
  });
});

test('reuse restores offline mode and headers on surviving and new pages', async () => {
  await withServer({'/headers': (req, res) => res.end(req.headers['x-session'] ?? 'absent')}, async ({origin}) => {
    await withLaunchScenario(async ({reusedContext}) => {
      for (const options of [{}, {extraHTTPHeaders:{'x-session':'original'}}]) {
        const first = await reusedContext(options);
        const page = await first.newPage();
        await first.setExtraHTTPHeaders({'x-session':'changed'});
        assert.equal(await (await page.goto(origin + '/headers')).text(), 'changed');
        await page.setExtraHTTPHeaders({'x-session':'page override'});
        await first.setOffline(true);
        const next = await reusedContext(options);
        assert.equal(next, first);
        for (const target of [page, await next.newPage()])
          assert.equal(await (await target.goto(origin + '/headers')).text(), options.extraHTTPHeaders?.['x-session'] ?? 'absent');
      }
      const offline = await reusedContext({offline:true});
      await offline.setOffline(false);
      assert.equal(await reusedContext({offline:true}), offline);
      await assert.rejects((await offline.newPage()).goto(origin + '/headers'), /ERR_INTERNET_DISCONNECTED/);
    });
  });
});

test('reuse restores geolocation and permissions after overrides', async () => {
  await withServer({'/': (req, res) => res.end('ok')}, async ({origin}) => {
    await withLaunchScenario(async ({reusedContext}) => {
      const options = {permissions:['geolocation'], geolocation:{latitude:12, longitude:34}};
      const first = await reusedContext(options);
      const page = await first.newPage();
      await first.clearPermissions();
      await first.setGeolocation({latitude:50, longitude:60});
      assert.equal(await reusedContext(options), first);
      await page.goto(origin);
      assert.equal(await page.evaluate(async () => (await navigator.permissions.query({name:'geolocation'})).state), 'granted');
      assert.equal(await page.evaluate(() => new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(p => resolve(p.coords.latitude), reject))), 12);
    });
  });
});
