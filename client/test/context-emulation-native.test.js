import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as engines from '../index.js';

const readSettings = () => ({
  language: navigator.language,
  languages: [...navigator.languages],
  locale: Intl.NumberFormat().resolvedOptions().locale,
  number: (1234.5).toLocaleString().replace(/\s/g, ' '),
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  offset: new Date('2024-01-15T12:00:00Z').getTimezoneOffset(),
  userAgent: navigator.userAgent,
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = { skip: !process.env[name.toUpperCase()], timeout: 45000 };

  test(name + ' context media is inherited by pages and survives partial page overrides', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    await assert.rejects(browser.newContext({colorScheme:'sepia'}), /colorScheme/);
    const events = [];
    browser.on('context', context => events.push(context));
    const context = await browser.newContext({colorScheme:'dark', reducedMotion:'reduce'});
    assert.deepEqual(events, [context]);
    const read = () => [
      matchMedia('(prefers-color-scheme: dark)').matches,
      matchMedia('(prefers-reduced-motion: reduce)').matches,
    ];
    const first = await context.newPage();
    await first.emulateMedia({colorScheme:'light'});
    assert.deepEqual(await first.evaluate(read), [false, true]);
    const second = await context.newPage();
    assert.deepEqual(await second.evaluate(read), [true, true]);
  });

  test(name + ' bypasses the content security policy in pages and popups', options, async t => {
    const server = createServer((_req, res) => {
      res.writeHead(200, {'content-type':'text/html', 'content-security-policy':"default-src 'none'"});
      res.end('<script>window.inline = 42</script>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(async () => { await browser.close(); server.close(); });
    await assert.rejects(browser.newContext({bypassCSP:'yes'}), /bypassCSP must be a boolean/);
    for (const [bypassCSP, expected] of [[undefined, undefined], [true, 42]]) {
      const context = await browser.newContext({bypassCSP});
      const page = await context.newPage();
      await page.goto(url);
      assert.equal(await page.evaluate(() => window.inline), expected);
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(url => { window.open(url); }, url)]);
      await popup.waitForLoadState();
      assert.equal(await popup.evaluate(() => window.inline), expected);
      await context.close();
    }
  });

  // Playwright's WebKit follows the host for null, so the same test differs
  // between a light and a dark Mac. EM-004 expects light on every host.
  test(name + ' resets colorScheme to light regardless of the host theme', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const read = () => ['light', 'dark'].filter(value => matchMedia(`(prefers-color-scheme: ${value})`).matches);
    for (const [colorScheme, initial] of [[undefined, 'light'], [null, 'light'], ['light', 'light'], ['dark', 'dark']]) {
      const context = await browser.newContext({colorScheme});
      const page = await context.newPage();
      assert.deepEqual(await page.evaluate(read), [initial], 'context ' + colorScheme);
      await page.emulateMedia({colorScheme:'dark'});
      assert.deepEqual(await page.evaluate(read), ['dark']);
      await page.emulateMedia({colorScheme:null});
      // Firefox keeps the context's own value underneath the page override.
      assert.deepEqual(await page.evaluate(read), [name === 'firefox' ? initial : 'light'], 'reset in context ' + colorScheme);
      await context.close();
    }
  });

  test(name + ' applies locale, timezone and user agent in isolated browser contexts', options, async t => {
    const requests = new Map();
    const server = createServer((req, res) => {
      requests.set(req.url, req.headers);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><script>
        window.settings = (${readSettings})();
        if (parent !== window) parent.postMessage(window.settings, '*');
      </script>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    });
    const url = 'http://127.0.0.1:' + server.address().port;

    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const baseline = await browser.newPage();
    await baseline.goto(url + '/default');
    const defaults = await baseline.evaluate(readSettings);
    const defaultHeaders = requests.get('/default');

    const french = { locale: 'fr-FR', timezoneId: 'Europe/Paris', userAgent: 'Blood test "France" \\ UA' };
    const german = { locale: 'de-DE', timezoneId: 'Pacific/Honolulu', userAgent: 'Blood test Germany' };
    const [contextA, contextB] = await Promise.all([
      browser.newContext(french),
      browser.newContext(german),
    ]);
    const [a1, b, a2] = await Promise.all([contextA.newPage(), contextB.newPage(), contextA.newPage()]);
    const expectedA = {
      locale: 'fr-FR', number: '1 234,5', timezone: 'Europe/Paris', offset: -60, userAgent: french.userAgent,
    };
    const expectedB = {
      locale: 'de-DE', number: '1.234,5', timezone: 'Pacific/Honolulu', offset: 600, userAgent: german.userAgent,
    };

    function checkSettings({ language, languages, ...actual }, expected, navigatorLocale = expected.locale) {
      assert.equal(language, navigatorLocale);
      assert.equal(languages[0], navigatorLocale);
      assert.deepEqual(actual, expected);
    }

    function checkHeaders(path, expected) {
      assert.equal(requests.get(path)?.['user-agent'], expected.userAgent);
      assert.equal(requests.get(path)?.['accept-language']?.split(',')[0], expected.locale);
    }

    for (const [page, path, expected] of [[a1, '/a1', expectedA], [b, '/b', expectedB], [a2, '/a2', expectedA]]) {
      checkSettings(await page.evaluate(readSettings), expected);
      await page.goto(url + path);
      checkSettings(await page.evaluate(() => window.settings), expected);
      checkHeaders(path, expected);
    }

    const [popup] = await Promise.all([
      a1.waitForEvent('popup', { timeout: 5000 }),
      a1.evaluate(url => { window.open(url); }, url + '/popup'),
    ]);
    await popup.waitForLoadState('domcontentloaded', { timeout: 5000 });
    checkSettings(await popup.evaluate(() => window.settings), expectedA);
    checkHeaders('/popup', expectedA);

    const crossOrigin = 'http://localhost:' + server.address().port;
    const frameSettings = await a1.evaluate(url => new Promise(resolve => {
      const frame = document.createElement('iframe');
      window.addEventListener('message', event => resolve(event.data), { once: true });
      frame.src = url;
      document.body.append(frame);
    }), crossOrigin + '/frame');
    checkSettings(frameSettings, expectedA);
    checkHeaders('/frame', expectedA);

    const workerSettings = await a1.evaluate(async source => {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      const worker = new Worker(url);
      try {
        return await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => {
            if (data.error) reject(new Error(data.error));
            else resolve(data.settings);
          };
          worker.onerror = event => reject(new Error(event.message));
        });
      } finally {
        worker.terminate();
        URL.revokeObjectURL(url);
      }
    }, `
      const settings = (${readSettings})();
      fetch(${JSON.stringify(url + '/worker')}).then(
        () => postMessage({ settings }),
        error => postMessage({ error: String(error) }),
      );
    `);
    // The worker must inherit the configured locale in both Intl and navigator.
    // Firefox applies the override to the worker navigator and keeps its
    // default User-Agent header on worker fetches.
    checkSettings(workerSettings, expectedA);
    checkHeaders('/worker', {
      userAgent: name === 'firefox' ? defaultHeaders['user-agent'] : expectedA.userAgent,
      locale: expectedA.locale,
    });

    await a1.goto(crossOrigin + '/cross');
    checkSettings(await a1.evaluate(() => window.settings), expectedA);
    checkHeaders('/cross', expectedA);

    checkSettings(await b.evaluate(readSettings), expectedB);
    assert.deepEqual(await baseline.evaluate(readSettings), defaults);
    await contextA.close();
    await contextB.close();
    const fresh = await browser.newPage({ userAgent: 'Owned page' });
    await fresh.goto(url + '/owned');
    assert.deepEqual(await fresh.evaluate(readSettings), { ...defaults, userAgent: 'Owned page' });
    assert.equal(requests.get('/owned')?.['user-agent'], 'Owned page');
    assert.equal(requests.get('/owned')?.['accept-language'], defaultHeaders['accept-language']);
    await fresh.close();
    const clean = await browser.newPage();
    await clean.goto(url + '/clean');
    assert.deepEqual(await clean.evaluate(readSettings), defaults);
    assert.equal(requests.get('/clean')?.['user-agent'], defaultHeaders['user-agent']);
    assert.equal(requests.get('/clean')?.['accept-language'], defaultHeaders['accept-language']);
  });

  test(name + ' rejects invalid emulation options and remains usable', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const defaults = await page.evaluate(readSettings);
    await assert.rejects(browser.newContext({ locale: 3 }), /locale must be a string/);
    await assert.rejects(browser.newContext({ userAgent: 'Bad\r\nUserAgent' }), /invalid header characters/);
    await assert.rejects(browser.newContext({ locale: 'not_a_locale' }), RangeError);
    await assert.rejects(browser.newPage({ timezoneId: 'Foo/Bar' }), /Invalid timezone ID: Foo\/Bar/);
    let invalid;
    await assert.rejects(async () => {
      invalid = await browser.newContext({ timezoneId: 'Baz/Qux' });
      await invalid.newPage();
    }, /Invalid timezone ID: Baz\/Qux/);
    if (invalid) {
      assert.deepEqual(invalid.pages(), []);
      await invalid.close();
    }
    assert.deepEqual(browser.contexts(), [page.context()]);
    assert.deepEqual(await page.evaluate(readSettings), defaults);
    const valid = await browser.newPage({ timezoneId: 'Pacific/Honolulu' });
    assert.equal((await valid.evaluate(readSettings)).timezone, 'Pacific/Honolulu');
  });
}
