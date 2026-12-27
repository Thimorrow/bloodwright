import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' overlays stay isolated, survive navigation and leave image assertions alone', {
    skip:!process.env[name.toUpperCase()], timeout:30000,
  }, async t => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.setHeader('content-security-policy', "style-src 'none'; script-src 'none'");
      response.end('<title>' + request.url + '</title><p>page</p>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const origin = 'http://127.0.0.1:' + server.address().port;
    const page = await (await browser.newContext()).newPage();
    const glass = () => page.evaluate(() => document.querySelectorAll('x-pw-glass').length);
    const appears = async () => {
      for (const end = performance.now() + 5000; !await glass();) assert.ok(performance.now() < end, 'overlay is missing');
    };
    await page.goto(origin + '/one');
    const plain = await page.screenshot();
    const same = async expected => assert.equal((await page.screenshot()).equals(plain), expected);

    const first = await page.screencast.showOverlay('<p>\u2028"overlay</p><img src="x" onerror="document.title=1">');
    const second = await page.screencast.showOverlay('<p>second</p>');
    assert.equal(await glass(), 1);
    await same(false);
    assert.deepEqual(await page.evaluate(() => [
      Object.getOwnPropertyNames(window).filter(key => key.includes('overlays')),
      document.querySelector('x-pw-glass').shadowRoot, document.elementFromPoint(20, 20)?.localName.startsWith('x-pw'),
    ]), [[], null, false]);

    await page.screencast.hideOverlays();
    await same(true);
    // A matcher must not reveal what the test has hidden.
    await page.screencast._withoutOverlays(async () => same(true));
    await same(true);
    await page.goto(origin + '/two');
    await appears();
    await same(true);
    await page.screencast.showOverlays();
    await same(false);
    await assert.rejects(page.screencast._withoutOverlays(async () => {
      await same(true);
      const added = await page.screencast.showOverlay('<p>added</p>');
      await page.reload();
      await appears();
      await same(true);
      await added.dispose();
      throw Error('capture failed');
    }), /capture failed/);
    await same(false);

    await first.dispose();
    await first.dispose();
    await second[Symbol.asyncDispose]();
    assert.equal(await glass(), 0);
    await same(true);
    await page.reload();
    assert.equal(await glass(), 0);
    assert.equal(await page.title(), '/two');

    await page.screencast.showOverlay('<p>brief</p>', {duration:1});
    assert.equal(await glass(), 0);
    await assert.rejects(page.screencast.showOverlay(1), TypeError);
    await assert.rejects(page.screencast.showOverlay('', {duration:NaN}), TypeError);
    const other = await page.context().newPage();
    const last = await page.screencast.showOverlay('<p>last</p>');
    assert.equal(await other.evaluate(() => document.querySelectorAll('x-pw-glass').length), 0);
    await page.close();
    await last.dispose();
    await assert.rejects(page.screencast.showOverlay('<p>closed</p>'), /closed/);
  });
}

// Width and height of a JPEG's start-of-frame segment.
function jpegSize(data) {
  for (let i = 2; i + 8 < data.length; i += 2 + data.readUInt16BE(i + 2))
    if (data[i + 1] >= 0xc0 && data[i + 1] <= 0xc3) return [data.readUInt16BE(i + 7), data.readUInt16BE(i + 5)];
}

async function until(check, label) {
  for (const end = performance.now() + 10000; !await check(); await sleep(20))
    assert.ok(performance.now() < end, 'Timed out waiting for ' + label);
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:60000};

  async function open(t) {
    const directory = await mkdtemp(join(tmpdir(), 'blood-screencast-'));
    t.after(() => rm(directory, {recursive:true, force:true}));
    const browser = await engines[name].launch({artifactsDir:join(directory, 'artifacts')});
    t.after(() => browser.close());
    const context = await browser.newContext({viewport:{width:1000, height:400}});
    const page = await context.newPage();
    await page.setContent('<body style="background:white">');
    let color = 0;
    const paint = () => page.evaluate(value => { document.body.style.background = value; }, ['red', 'blue', 'green'][color++ % 3]);
    return {directory, browser, context, page, paint};
  }

  test(name + ' screencast delivers scaled JPEG frames, restarts and disposes', options, async t => {
    const {page, paint} = await open(t);
    await page.screencast.stop();
    const frames = [];
    const size = {width:500, height:400};
    const handle = await page.screencast.start({onFrame:frame => frames.push(frame), size});
    await assert.rejects(page.screencast.start(), /Screencast is already started/);
    await paint();
    await until(() => frames.length && jpegSize(frames.at(-1).data)[0] === 500, 'a scaled frame');
    const frame = frames.at(-1);
    assert.equal(frame.buffer, frame.data);
    assert.deepEqual([...frame.data.subarray(0, 2)], [0xff, 0xd8]);
    assert.deepEqual(jpegSize(frame.data), [500, 200]);
    assert.deepEqual([frame.viewportWidth, frame.viewportHeight, typeof frame.timestamp], [1000, 400, 'number']);
    await handle.dispose();
    const count = frames.length;
    await paint();
    await sleep(300);
    assert.equal(frames.length, count);

    {
      const next = [];
      await using _ = await page.screencast.start({onFrame:({data}) => next.push(data), size:{width:320, height:240}, quality:50});
      await handle.dispose();
      await paint();
      await until(() => next.length && jpegSize(next.at(-1))[0] === 320, 'a frame of the new size');
    }
    await (await page.screencast.start())[Symbol.asyncDispose]();
    await assert.rejects(page.screencast.start({fps:-1}), /"fps" must be a positive number, got -1/);
    await assert.rejects(page.screencast.start({quality:101}), TypeError);
    await assert.rejects(page.screencast.start({onFrame:1}), TypeError);
  });

  test(name + ' screencast waits for onFrame before the next frame', options, async t => {
    const {page, paint} = await open(t);
    const gate = Promise.withResolvers();
    let calls = 0;
    await page.screencast.start({onFrame:async () => { calls++; await gate.promise; }});
    await until(async () => { await paint(); return calls; }, 'the first frame');
    for (let i = 0; i < 10; i++) { await paint(); await sleep(50); }
    assert.equal(calls, 1);
    gate.resolve();
    await until(async () => { await paint(); return calls > 1; }, 'frames after release');
    await page.screencast.stop();

    // Neither a callback which never returns nor one which throws blocks stop().
    let entered = false;
    await page.screencast.start({onFrame:() => { entered = true; return new Promise(() => {}); }});
    await until(async () => { await paint(); return entered; }, 'a pending callback');
    await page.screencast.stop();
  });

  test(name + ' screencast records videos and completes them when the page or context closes', options, async t => {
    const {directory, context, page, paint} = await open(t);
    const webm = async path => assert.equal((await readFile(path)).subarray(0, 4).toString('hex'), '1a45dfa3');
    const artifacts = async () => (await readdir(join(directory, 'artifacts'))).filter(file => file.endsWith('.webm'));
    for (const file of ['one.webm', 'two.webm']) {
      const handle = await page.screencast.start({path:join(directory, file), size:{width:500, height:400}});
      await paint();
      await handle.dispose();
      await webm(join(directory, file));
    }
    assert.equal((await artifacts()).length, 2);

    const second = await context.newPage();
    await second.screencast.start({path:join(directory, 'closed.webm'), onFrame:() => {}});
    await second.close();
    await assert.rejects(second.screencast.stop(), /Target page, context or browser has been closed/);
    await assert.rejects(second.screencast.start(), /closed/);
    await page.screencast.start({path:join(directory, 'context.webm')});
    await context.close();
    const files = await artifacts();
    assert.equal(files.length, 4);
    for (const file of files) await webm(join(directory, 'artifacts', file));
    // As in Playwright, closing does not copy the video to the requested path.
    await assert.rejects(stat(join(directory, 'closed.webm')), {code:'ENOENT'});
  });

  test(name + ' screencast records mp4 only where the browser can', options, async t => {
    const {directory, context, page, paint} = await open(t);
    const path = join(directory, 'video.mp4');
    if (name !== 'chromium') {
      await assert.rejects(page.screencast.start({path}), /Recording mp4 video is not supported in this browser/);
      await page.screencast.start();
      return page.screencast.stop();
    }
    const frames = [];
    await page.screencast.start({path, size:{width:500, height:400}, onFrame:({data}) => frames.push(data)});
    await paint();
    await until(() => frames.length, 'a frame');
    await page.screencast.stop();
    assert.ok((await readFile(path)).includes('av01'));
    await page.screencast.start({path:join(directory, 'closed.mp4')});
    await context.close();
    const artifacts = join(directory, 'artifacts');
    const videos = [];
    for (const entry of await readdir(artifacts, {withFileTypes:true}))
      if (entry.name.endsWith('.mp4')) videos.push((await readFile(join(artifacts, entry.name))).includes('av01'));
    assert.deepEqual(videos, [true, true]);
  });
}

test('chromium showChapter shows its title for the duration', {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
  process.env.BLOOD_UPSTREAM_REFERENCE = '1';
  t.after(() => delete process.env.BLOOD_UPSTREAM_REFERENCE);
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const shown = page.screencast.showChapter('<Intro>', {description:'First', duration:1500});
  await until(async () => (await page.locator('x-pw-user-overlays').allTextContents()).join('') === '<Intro>First', 'the chapter');
  await shown;
  assert.equal(await page.locator('x-pw-user-overlays').count(), 0);
  await assert.rejects(page.screencast.showChapter(1), TypeError);
});
