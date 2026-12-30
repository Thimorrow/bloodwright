import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';
import * as engines from '../index.js';
import { ffmpegPath, Videos } from '../video.js';

const sleep = ms => new Promise(done => setTimeout(done, ms));
const paint = (page, color) => page.evaluate(color => { document.body.style.background = color; }, color);

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-video-test-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return dir;
}

function processes() {
  if (process.platform === 'win32') {
    const list = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name LIKE 'ffmpeg%.exe'\" | ForEach-Object { Write-Output \"$($_.ProcessId) $($_.ParentProcessId)\" }"],
    {encoding:'utf8', timeout:10000});
    return list.trim().split(/\r?\n/).filter(Boolean).map(line => {
      const [pid, ppid] = line.split(' ').map(Number);
      return {pid, ppid};
    });
  }
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat=,comm='], {encoding:'utf8'}).split('\n')
    .map(line => line.trim().split(/\s+/)).filter(([, , stat, comm]) => comm?.includes('ffmpeg') && !stat.startsWith('Z'))
    .map(([pid, ppid]) => ({pid:Number(pid), ppid:Number(ppid)}));
}
const encoders = () => processes().filter(item => item.ppid === process.pid).length;

// Decode with the same ffmpeg build. Each output is one averaged pixel per
// frame, taken from a small square at the given position.
function decode(input, t, {x = 100, y = 100} = {}, image) {
  const dir = directory(t);
  const {stderr} = spawnSync(ffmpegPath(), [...input, '-r', '25',
    '-vf', `crop=16:16:${x}:${y},scale=1:1,format=rgb24`, join(dir, '%05d.png')], {encoding:'utf8', input:image});
  const colors = readdirSync(dir).sort().map(name => {
    const png = readFileSync(join(dir, name));
    const at = png.indexOf('IDAT');
    const [, r, g, b] = inflateSync(png.subarray(at + 4, at + 4 + png.readUInt32BE(at - 4)));
    return r > 200 && g > 200 && b > 200 ? 'white' : r > 200 && g < 60 && b < 60 ? 'red' :
      g > 200 && r < 60 && b < 60 ? 'lime' : b > 200 && r < 60 && g < 60 ? 'blue' : [r, g, b].join();
  });
  return {stderr, colors};
}

function read(file, t, at) {
  const {stderr, colors} = decode(['-i', file], t, at);
  const time = stderr.match(/Duration: (\d+):(\d+):([\d.]+)/);
  const stream = stderr.match(/Stream #0:0.*Video: vp9.*?, (\d+)x(\d+).*?, ([\d.]+) fps/);
  assert.ok(time && stream, stderr);
  return {width:+stream[1], height:+stream[2], fps:+stream[3], colors,
    duration:(+time[1] * 60 + +time[2]) * 60 + +time[3]};
}

// The browser delivers a frame some time after the page has changed. Call this
// before the page opens. The result waits until its latest frame has the color.
function watchFrames(browser, t) {
  const {videos} = browser._driver, {receive} = videos, frames = new Map();
  videos.receive = function(event) {
    if (event.event === 'frame') frames.set(event.page, event.data);
    return receive.call(this, event);
  };
  return async (page, color, at) => {
    let checked, shown;
    for (const end = performance.now() + 15000; performance.now() < end; await sleep(20)) {
      const frame = frames.get(page._id);
      if (frame === checked) continue;
      checked = frame;
      [shown] = decode(['-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0'], t, at, Buffer.from(frame, 'base64')).colors;
      if (shown === color) return;
    }
    assert.fail(`Expected a ${color} frame, the latest is ${shown}`);
  };
}

// Drive the recorder without a browser for cases which depend on timing there.
function record(dir, size) {
  const videos = new Videos({engine:'chromium'});
  const {key} = videos.configure({dir, size}, null);
  videos.receive({event:'video', page:'page', key});
  return {videos, video:videos.of('page')};
}

test('a page without any frame gets a white video', {timeout:30000}, async t => {
  const dir = directory(t);
  for (const size of [{width:374, height:666}, {width:1904, height:608}]) {
    const {videos, video} = record(dir, size);
    await videos.close();
    const result = read(await video.path(), t, {x:size.width - 16, y:size.height - 16});
    assert.deepEqual([result.width, result.height], [size.width, size.height]);
    assert.deepEqual([...new Set(result.colors)], ['white']);
    assert.ok(result.duration >= 1, String(result.duration));
  }
});

test('a failed encoder is reported and does not block closing', {timeout:30000}, async t => {
  const dir = directory(t);
  const previous = process.env.BLOOD_FFMPEG;
  t.after(() => {
    if (previous === undefined) delete process.env.BLOOD_FFMPEG;
    else process.env.BLOOD_FFMPEG = previous;
  });
  if (process.platform === 'win32') {
    // Exercise a real failing process even where CreateProcess ignores shebangs.
    process.env.BLOOD_FFMPEG = join(dir, 'ffmpeg.exe');
    const source = join(dir, 'encoder.cs');
    writeFileSync(source, 'class Encoder { static int Main() { System.Console.Error.WriteLine("broken encoder"); return 3; } }');
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    execFileSync(compiler, ['/nologo', '/out:' + process.env.BLOOD_FFMPEG, source]);
  } else {
    process.env.BLOOD_FFMPEG = join(dir, 'ffmpeg');
    writeFileSync(process.env.BLOOD_FFMPEG, '#!/bin/sh\necho broken encoder >&2\nexit 3\n', {mode:0o700});
  }
  const warned = once(process, 'warning');
  const {videos, video} = record(dir, {width:320, height:240});
  const saved = assert.rejects(video.saveAs(join(dir, 'copy.webm')), /Video recording failed: ffmpeg exited with code 3\nbroken encoder/);
  await videos.close();
  await saved;
  assert.match((await warned)[0].message, /broken encoder/);
  await video.delete();
  assert.equal(encoders(), 0);
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:60000};

  test(name + ' records frames at their time and one file per page', options, async t => {
    const dir = directory(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({recordVideo:{dir}});
    const recorded = watchFrames(browser, t);
    const started = performance.now();
    const page = await context.newPage();
    await page.setContent('<body style="background:red">');
    await sleep(1000);
    await paint(page, 'blue');
    await sleep(1000);
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('about:blank'); })]);
    await paint(popup, 'lime');
    await recorded(popup, 'lime');
    assert.equal(encoders(), 2);
    const copy = join(dir, 'copies', 'pending.webm');
    const order = [];
    const saved = page.video().saveAs(copy).then(() => order.push('saved'));
    context.on('close', () => order.push('closed'));
    await context.close();
    assert.deepEqual(order, ['saved', 'closed']);
    await saved;
    const elapsed = (performance.now() - started) / 1000;
    assert.equal(encoders(), 0);

    const path = await page.video().path();
    const other = await popup.video().path();
    assert.deepEqual(readdirSync(dir).filter(file => file.endsWith('.webm')).sort(), [basename(path), basename(other)].sort());
    const video = read(path, t);
    assert.deepEqual([video.width, video.height, video.fps], [800, 450, 25]);
    // The last frame stays visible for at least one second. At the end of its
    // input ffmpeg repeats it once more for as long as an earlier frame.
    assert.ok(video.duration > 2.4 && video.duration < elapsed + 2.2, video.duration + ' of ' + elapsed);
    const red = video.colors.indexOf('red'), blue = video.colors.indexOf('blue');
    assert.ok(red >= 0 && blue - red > 15 && blue - red < 60, video.colors.join());
    const second = read(other, t);
    assert.deepEqual([second.width, second.height, second.colors.at(-1)], [800, 450, 'lime']);
    assert.ok(second.duration >= 1 && second.duration < video.duration, String(second.duration));

    const after = join(dir, 'copies', 'after.webm');
    await page.video().saveAs(after);
    assert.deepEqual(readFileSync(after), readFileSync(copy));
    await page.video().delete();
    assert.equal(existsSync(path), false);
    assert.equal(existsSync(copy), true);
    await assert.rejects(page.video().saveAs(after), /File already deleted/);
  });

  test(name + ' finishes a file when its page closes and honors size and fps', options, async t => {
    const dir = directory(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const size = {width:500, height:400};
    const context = await browser.newContext({viewport:size, recordVideo:{dir, size, fps:50}});
    const recorded = watchFrames(browser, t);
    const page = await context.newPage();
    // A page can close before the browser has drawn anything.
    const blank = await context.newPage();
    await blank.close();
    assert.ok(read(await blank.video().path(), t).duration >= 1);
    await blank.video().delete();
    assert.equal(existsSync(await blank.video().path()), false);
    await page.setContent('<body style="margin:0;background:lime"><div style="position:fixed;right:0;bottom:0;width:60px;height:60px;background:red">');
    await recorded(page, 'red', {x:470, y:370});
    await page.close();
    const file = await page.video().path();
    const video = read(file, t, {x:470, y:370});
    assert.deepEqual([video.width, video.height, video.fps, video.colors.at(-1)], [500, 400, 50, 'red']);
    assert.equal(context.pages().length, 0);
    assert.equal(encoders(), 0);

    // browser.newPage() owns its context. Closing the page ends both. The
    // browser scales a larger viewport down to the requested size.
    const scaled = await browser.newPage({viewport:{width:1000, height:800}, recordVideo:{dir, size}});
    await scaled.setContent('<body style="margin:0;background:lime"><div style="position:fixed;right:0;bottom:0;width:120px;height:120px;background:red">');
    await recorded(scaled, 'red', {x:460, y:360});
    const discarded = scaled.video().delete();
    const kept = join(dir, 'kept.webm');
    const copied = scaled.video().saveAs(kept);
    await scaled.close();
    await Promise.all([copied, discarded]);
    assert.equal(existsSync(await scaled.video().path()), false);
    assert.equal(read(kept, t, {x:460, y:360}).colors.at(-1), 'red');
    assert.equal(read(kept, t, {x:400, y:300}).colors.at(-1), 'lime');
  });

  test(name + ' leaves a complete file and no encoder when the browser closes or dies', options, async t => {
    const dir = directory(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close().catch(() => {}));
    const context = await browser.newContext({recordVideo:{dir}});
    const recorded = watchFrames(browser, t);
    const page = await context.newPage();
    await page.setContent('<body style="background:red">');
    await recorded(page, 'red');
    await browser.close();
    assert.equal(encoders(), 0);
    assert.equal(read(await page.video().path(), t).colors.at(-1), 'red');
    await assert.rejects(page.video().saveAs(join(dir, 'late.webm')), /browser has been closed/);
    await page.video().delete();
    assert.equal(existsSync(await page.video().path()), false);

    // Kill the whole client. Nothing is left that could clean up after it.
    const script = `
      const engines = await import(${JSON.stringify(new URL('../index.js', import.meta.url).href)});
      const browser = await engines[${JSON.stringify(name)}].launch();
      const page = await (await browser.newContext({recordVideo:{dir:${JSON.stringify(dir)}}})).newPage();
      await page.setContent('<body style="background:red">');
      await new Promise(done => setTimeout(done, 500));
      console.log(await page.video().path());
      await new Promise(done => setTimeout(done, 60000));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {stdio:['ignore', 'pipe', 'inherit']});
    t.after(() => child.kill('SIGKILL'));
    const [file] = await once(createInterface({input:child.stdout}), 'line');
    const owned = processes().filter(item => item.ppid === child.pid);
    assert.equal(owned.length, 1);
    child.kill('SIGKILL');
    const deadline = performance.now() + 5000;
    while (processes().some(item => item.pid === owned[0].pid) && performance.now() < deadline) await sleep(50);
    assert.equal(processes().some(item => item.pid === owned[0].pid), false);
    assert.equal(dirname(file), dir);
    assert.equal(read(file, t).colors.at(-1), 'red');
  });

  test(name + ' does nothing for contexts without recordVideo', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    assert.equal(page.video(), null);
    assert.equal(browser._driver.videos, undefined);
    // The driver must not even start a stream. It would arrive here.
    const events = [];
    browser._driver.videos = {receive:event => events.push(event), disconnect() {}, close() {}};
    await paint(page, 'red');
    await page.screenshot();
    await (await browser.newContext()).newPage();
    assert.deepEqual(events, []);
    assert.equal(encoders(), 0);
  });

  test(name + ' rejects unusable recordings before creating a context', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const dir = directory(t);
    for (const [recordVideo, message] of [
      [{dir, fps:0}, /"recordVideo.fps" must be a positive number, got 0/],
      [{dir, size:{width:0, height:10}}, /recordVideo.size.width/],
      [{dir, showActions:{}}, /Unsupported recordVideo option showActions/],
    ]) await assert.rejects(browser.newContext({recordVideo}), message);
    const previous = process.env.BLOOD_FFMPEG;
    process.env.BLOOD_FFMPEG = join(dir, 'missing');
    try { await assert.rejects(browser.newContext({recordVideo:{dir}}), /requires the ffmpeg build.*missing.*Run \.\/pw install/); }
    finally {
      if (previous === undefined) delete process.env.BLOOD_FFMPEG;
      else process.env.BLOOD_FFMPEG = previous;
    }
    assert.deepEqual(browser.contexts(), []);
    // Without a directory the files last as long as the browser.
    const page = await browser.newPage({viewport:null, recordVideo:{}});
    const path = await page.video().path();
    await page.close();
    const video = read(path, t);
    assert.deepEqual([video.width, video.height], [800, 600]);
    await browser.close();
    assert.equal(existsSync(dirname(path)), false);
  });
}
