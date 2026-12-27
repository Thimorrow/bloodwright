import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installCapture } from '../capture.js';
import * as engines from '../index.js';
import { takeScreenshot } from '../screenshot-steps.js';
import { snapshotTarget } from '../snapshot-name.js';

const { TimeoutError } = engines.errors;

function recorder(replies) {
  const steps = [];
  const request = async (method, selector, value) => {
    steps.push(method.replace('capture.screenshot', '') || 'start');
    const reply = method.endsWith('.cancel') ? '' : replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { steps, request };
}

test('a waiting screenshot continues with short steps', async () => {
  const { steps, request } = recorder(['~fonts', '~fonts', 'aW1n']);
  assert.equal(await takeScreenshot({}, { request, value: '{}', timeout: 1000 }), 'aW1n');
  assert.deepEqual(steps, ['start', '.wait', '.wait']);
});

test('a screenshot timeout names the reason and restores the page', async () => {
  const { steps, request } = recorder(Array(100).fill('~waiting for fonts to load...'));
  await assert.rejects(takeScreenshot({}, { request, value: '{}', timeout: 60 }), error => {
    assert.ok(error instanceof TimeoutError);
    assert.equal(error.message, 'capture.screenshot: Timeout 60ms exceeded waiting for fonts to load...');
    return true;
  });
  assert.equal(steps.at(-1), '.cancel');
  assert.equal(steps.filter(step => step === '.cancel').length, 1);
});

test('screenshots of one page do not overlap and a failure does not block the next', async () => {
  const { steps, request } = recorder(['~wait', new Error('first'), 'Mg==', 'Mw==']);
  const page = {}, options = { request, value: '{}', timeout: 1000 };
  const results = await Promise.allSettled([1, 2, 3].map(() => takeScreenshot(page, options)));
  assert.equal(results[0].reason.message, 'first');
  assert.deepEqual(results.slice(1).map(result => result.value), ['Mg==', 'Mw==']);
  assert.deepEqual(steps, ['start', '.wait', 'start', 'start']);
});

test('the hook runs once between preparation and capture', async () => {
  const { steps, request } = recorder(['~fonts', '', 'aW1n']);
  await takeScreenshot({}, { request, value: '{}', timeout: 1000, beforeCapture: async () => { steps.push('hook'); } });
  assert.deepEqual(steps, ['.prepare', '.prepare', 'hook', '.wait']);

  const failed = recorder(['']);
  await assert.rejects(takeScreenshot({}, {
    request: failed.request, value: '{}', timeout: 1000, beforeCapture: () => { throw new Error('hook failed'); },
  }), /hook failed/);
  assert.deepEqual(failed.steps, ['.prepare', '.cancel']);
});

test('the timeout covers a driver command that never answers', async () => {
  const steps = [];
  const request = method => {
    steps.push(method.replace('capture.screenshot', ''));
    if (method.endsWith('.prepare')) return Promise.resolve('');
    return new Promise(() => {});
  };
  await assert.rejects(takeScreenshot({}, { request, value: '{}', timeout: 60, beforeCapture: () => {} }),
    { name: 'TimeoutError', message: 'capture.screenshot: Timeout 60ms exceeded' });
  assert.deepEqual(steps, ['.prepare', '.wait', '.cancel']);
});

test('the after hook runs once the image exists and counts against the timeout', async t => {
  const { steps, request } = recorder(['aW1n']);
  const page = {};
  installCapture(page, request);
  await page.screenshot({ __testHookAfterScreenshot: () => { steps.push('hook'); } });
  assert.deepEqual(steps, ['start', 'hook']);

  let timer;
  t.after(() => clearTimeout(timer));
  await assert.rejects(takeScreenshot({}, {
    request: recorder(['aW1n']).request, value: '{}', timeout: 60,
    afterCapture: () => new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
  }), /Timeout 60ms exceeded/);
});

test('screenshot options are rejected before the driver is used', async () => {
  const page = {};
  installCapture(page, () => assert.fail('No request expected'));
  await assert.rejects(page.screenshot({ quality: 50 }), /options\.quality is unsupported for the png screenshots/);
  await assert.rejects(page.screenshot({ path: 'file.txt' }), /path: unsupported mime type "text\/plain"/);
});

test('snapshots without a name are numbered per test', () => {
  const name = info => snapshotTarget(info).parts[0];
  const info = { titlePath: ['group', 'takes a/b shot'], file:'/tests/ui/file.spec.ts' };
  assert.equal(name(info), 'group-takes-a-b-shot-1.png');
  assert.equal(name(info), 'group-takes-a-b-shot-2.png');
  // Configured projects list the spec file first. It is already the folder.
  assert.equal(name({ ...info, project:{testDir:'/tests'}, titlePath:['ui/file.spec.ts', ...info.titlePath] }), 'group-takes-a-b-shot-1.png');
  const long = { titlePath: ['x'.repeat(80), 'y'.repeat(80)] };
  const first = name(long);
  assert.match(first, /^x+-[0-9a-f]{5}-y+-1\.png$/);
  assert.equal(first.length, 104);
  assert.notEqual(name(long), first);
});

test('snapshot names are safe file names and repeated artifacts are numbered', () => {
  const info = { titlePath: ['shot'] };
  assert.deepEqual(snapshotTarget(info, '../a b.txt'), {parts:['-a-b.txt'], label:'-a-b.txt'});
  assert.deepEqual(snapshotTarget(info, ['a b', 'c.txt']), {parts:['a b', 'c.txt'], label:'a b/c.txt'});
  assert.deepEqual(snapshotTarget(info, ['a b', 'c.txt']), {parts:['a b', 'c.txt'], label:'a b/c-1.txt'});
  assert.deepEqual(snapshotTarget(info, 'tree.aria.yml').parts, ['tree.aria.yml']);
});

async function pixels(buffer) {
  const { default: bundle } = await import('../../bench/node_modules/playwright-core/lib/utilsBundle.js');
  const png = bundle.PNG.sync.read(buffer);
  return {
    size: [png.width, png.height],
    at: (x, y) => png.data.toString('hex', (y * png.width + x) * 4, (y * png.width + x) * 4 + 3),
  };
}

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

const html = (response, body) => response.setHeader('content-type', 'text/html').end('<!doctype html>' + body);

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(`${name} screenshots wait without blocking the page and survive hostile documents`, {
    skip: !process.env[name.toUpperCase()], timeout: 90000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const open = async (width = 200, height = 150) => {
      const page = await browser.newPage();
      await page.setViewportSize({ width, height });
      return page;
    };

    await t.test('other commands run while a screenshot waits for an element', async () => {
      const page = await open();
      await page.setContent('<body style="margin:0"><div style="width:20px;height:10px;background:red;display:none"></div>');
      const shot = page.locator('div').screenshot({ timeout: 10000 });
      await page.waitForTimeout(150);
      const started = performance.now();
      await page.evaluate(() => { document.querySelector('div').style.display = 'block'; });
      assert.ok(performance.now() - started < 2000);
      const image = await pixels(await shot);
      assert.deepEqual(image.size, [20, 10]);
      assert.equal(image.at(5, 5), 'ff0000');
    });

    await t.test('an element that moves for longer than one step is not cropped halfway', async () => {
      const page = await open();
      await page.setContent(`<style>@keyframes move { from { margin-left:0 } to { margin-left:99px } }
        body { margin:0 } div { width:20px; height:20px; background:blue; animation:move 1.3s linear forwards }</style><div></div>`);
      const image = await pixels(await page.locator('div').screenshot());
      assert.deepEqual(image.size, [20, 20]);
      assert.deepEqual([image.at(0, 0), image.at(19, 19)], ['0000ff', '0000ff']);
      assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('div')).marginLeft), '99px');
    });

    await t.test('a stalled font ends in a timeout and leaves the page unchanged', async t => {
      const port = await serve(t, (request, response) => {
        if (request.url === '/font.woff2') return; // Never answered.
        html(response, '<style>@font-face { font-family:slow; src:url(/font.woff2) } p { font-family:slow }</style><p>text</p>');
      });
      const page = await open();
      await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit' });
      await page.locator('p').waitFor({ state: 'attached' });
      await assert.rejects(page.screenshot({ timeout: 400, style: 'p { color:red }' }), error => {
        assert.ok(error instanceof TimeoutError);
        assert.match(error.message, /Timeout 400ms exceeded waiting for fonts to load/);
        return true;
      });
      assert.equal(await page.evaluate(() => document.querySelectorAll('style').length), 1);
    });

    await t.test('globals replaced by the page do not matter', async () => {
      const page = await open();
      await page.setContent('<body style="margin:0;background:lime"><div style="width:30px;height:30px;background:red"></div>');
      await page.evaluate(() => { delete window.Array; JSON.stringify = () => 'broken'; });
      assert.equal((await pixels(await page.screenshot())).at(10, 10), 'ff0000');
      assert.equal((await pixels(await page.screenshot({ fullPage: true }))).at(100, 100), '00ff00');
    });

    await t.test('masks reach cross-origin frames, also nested ones, and disappear again', async t => {
      const port = await serve(t, (request, response) => {
        const { port } = request.socket.address();
        const frame = (host, path) => `<iframe style="border:0;position:absolute;left:20px;top:20px;width:120px;height:100px" src="http://${host}:${port}${path}"></iframe>`;
        if (request.url === '/') html(response, '<body style="margin:0">' + frame('localhost', '/middle'));
        else if (request.url === '/middle') html(response, '<body style="margin:0"><b style="position:absolute;width:10px;height:10px;background:blue"></b>' + frame('127.0.0.1', '/inner'));
        else html(response, '<body style="margin:0"><i style="position:absolute;width:10px;height:10px;background:red"></i>');
      });
      const page = await open();
      await page.goto(`http://127.0.0.1:${port}/`);
      const middle = page.frameLocator('iframe');
      const inner = middle.frameLocator('iframe');
      const before = await pixels(await page.screenshot());
      assert.deepEqual([before.at(25, 25), before.at(45, 45)], ['0000ff', 'ff0000']);
      const masked = await pixels(await page.screenshot({ mask: [middle.locator('b'), inner.locator('i')], maskColor: '#00ff00' }));
      assert.deepEqual([masked.at(25, 25), masked.at(45, 45)], ['00ff00', '00ff00']);
      const styled = await pixels(await page.screenshot({ style: 'b, i { background:black !important }' }));
      assert.deepEqual([styled.at(25, 25), styled.at(45, 45)], ['000000', '000000']);
      const after = await pixels(await page.screenshot());
      assert.deepEqual([after.at(25, 25), after.at(45, 45)], ['0000ff', 'ff0000']);
    });

    await t.test('a page that keeps navigating is captured', async t => {
      const port = await serve(t, (request, response) => html(response,
        `<body style="background:lime"><script>const n = +location.search.slice(1); if (n < 25) setTimeout(() => location.href = '/?' + (n + 1), 1)</script>`));
      const page = await open();
      await page.goto(`http://127.0.0.1:${port}/?0`);
      for (let i = 0; i < 5; i++) assert.deepEqual((await pixels(await page.screenshot({ fullPage: true }))).size, [200, 150]);
    });

    await t.test('a path creates its directories', async t => {
      const directory = mkdtempSync(join(tmpdir(), 'blood-screenshot-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const page = await open();
      const path = join(directory, 'a', 'b', 'shot.png');
      assert.deepEqual((await pixels(await page.screenshot({ path }))).size, [200, 150]);
      assert.ok(existsSync(path));
    });

    if (name === 'webkit' && process.platform !== 'darwin') {
      await t.test('an image beyond the size limit is an error', async () => {
        const page = await open();
        await page.setContent('<body style="margin:0"><div style="height:33000px"></div>');
        await assert.rejects(page.screenshot({ fullPage: true }), /larger than 32767 pixels/);
      });
    }
  });
}

test('a Chromium viewport screenshot is clipped to the viewport, not to a wider mobile layout', async t => {
  const clips = [];
  const request = async (method, selector, value) => { clips.push([method, JSON.parse(method === 'screenshot' ? '{}' : value).clip]); return 'aW1n'; };
  const viewport = {width:320, height:480};
  const full = {x:0, y:0, ...viewport};
  const page = installCapture({_driver:{engine:'chromium'}}, request, viewport);
  await page.screenshot();
  await page.screenshot({fullPage:true});
  await page.screenshot({clip:{x:10, y:10, width:100, height:150}});
  await page._locatorScreenshot('p');
  await installCapture({_driver:{engine:'webkit'}}, request, viewport).screenshot();
  await installCapture({_driver:{engine:'chromium'}}, request, null).screenshot();
  assert.deepEqual(clips.map(([, clip]) => clip), [full, undefined, {x:10, y:10, width:100, height:150}, undefined, undefined, undefined]);

  // Only a mobile page gives up the short command for a path.
  const directory = mkdtempSync(join(tmpdir(), 'blood-shot-'));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const path = join(directory, 'a.png');
  writeFileSync(path, 'image');
  clips.length = 0;
  await installCapture({_driver:{engine:'chromium'}}, request, viewport).screenshot({path});
  await installCapture({_driver:{engine:'chromium'}, _context:{_isMobile:true}}, request, viewport).screenshot({path});
  assert.deepEqual(clips, [['screenshot', undefined], ['capture.screenshot', full]]);
});
