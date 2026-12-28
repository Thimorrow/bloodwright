import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { installCapture } from '../capture.js';
import { expect } from '../expect.js';
import { Locator } from '../locators.js';
import { buildTestInfo, getActiveTestContext, runWithTestContext } from '../test.js';

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function chunk(name, data) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(name), data, Buffer.alloc(4)]);
  bytes.writeUInt32BE(data.length);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function image({ width = 4, height = 4, changed = 0, shade = 0 } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const stride = 1 + width * 3;
  const pixels = Buffer.alloc(height * stride, 255);
  for (let y = 0; y < height; y++) pixels[y * stride] = 0;
  for (let i = 0; i < changed; i++) {
    const offset = Math.floor(i / width) * stride + 1 + (i % width) * 3;
    pixels.fill(shade, offset, offset + 3);
  }
  return Buffer.concat([signature, chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

async function fixture(t, actual) {
  const root = await mkdtemp(join(process.env.BLOOD_SCREENSHOT_TEST_TMP ?? tmpdir(), 'blood-screenshot-options-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'generated.spec.js');
  const snapshotDir = file + '-snapshots';
  const expected = join(snapshotDir, 'view-test.png');
  const output = join(root, 'output');
  await Promise.all([mkdir(snapshotDir), mkdir(output)]);
  await writeFile(expected, image());
  const attachments = [];
  const info = {
    file,
    project: { name: 'test' },
    outputPath: () => output,
    attachments,
  };
  const calls = [];
  const page = installCapture({ mainFrame() {} }, async (method, selector, payload) => {
    calls.push([method, selector, JSON.parse(payload)]);
    return actual.toString('base64');
  });
  const locator = new Locator({ page: () => page }, '#card');
  return { page, locator, calls, attachments, expected, file, run: fn => runWithTestContext({ info }, fn) };
}

test('screenshot and PNG matchers prefer the path returned by test info', async t => {
  const actual = image({changed:4});
  const { page, file } = await fixture(t, actual);
  const info = buildTestInfo({scopes:[], annotations:[], title:'view'},
    {title:'view', retry:0, file, browserName:'test'});
  info.outputPath = () => join(file, '..', 'output');
  const path = info.snapshotPath('view.png', {kind:'screenshot'});
  assert.equal(path, join(info.snapshotDir, 'view-test-' + process.platform + '.png'));
  await writeFile(path, actual);
  await runWithTestContext({info}, async () => {
    await expect(page).toHaveScreenshot('view.png');
    expect(actual).toMatchSnapshot('view.png');
    await assert.rejects(expect(page).toHaveScreenshot('missing.png'), error => {
      assert.equal(error.matcherResult.expected, info.snapshotPath('missing.png', {kind:'screenshot'}));
      assert.match(error.message, /doesn't exist/);
      return true;
    });
  });
});

test('screenshot and PNG buffer options apply the same pixel limit', async t => {
  const changed = image({changed:4});
  const {page, run} = await fixture(t, changed);
  await run(async () => {
    await expect(page).toHaveScreenshot({name:'view.png', maxDiffPixels:4});
    expect(changed).toMatchSnapshot({name:'view.png', maxDiffPixels:4});
    assert.throws(() => expect(changed).toMatchSnapshot('view.png', {maxDiffPixels:3}), /4 pixels/);
  });
});

test('named screenshot applies the default and explicit color thresholds', async t => {
  const { page, run } = await fixture(t, image({ changed: 4, shade: 240 }));
  await run(async () => {
    await expect(page).toHaveScreenshot('view.png');
    await expect(page).toHaveScreenshot('view.png', { threshold: 1 });
    await assert.rejects(expect(page).toHaveScreenshot('view.png', { threshold: 0 }), /4 pixels/);
    await expect(page).toHaveScreenshot('view.png', { threshold: 0, maxDiffPixels: 4 });
  });
});

test('named screenshot uses the inclusive, stricter pixel limit when both limits are set', async t => {
  const { page, run } = await fixture(t, image({ changed: 4 }));
  await run(async () => {
    await assert.rejects(expect(page).toHaveScreenshot('view.png'), /4 pixels/);
    await expect(page).toHaveScreenshot('view.png', { maxDiffPixels: 4 });
    await expect(page).toHaveScreenshot('view.png', { maxDiffPixels: 4.5 });
    await expect(page).toHaveScreenshot('view.png', { maxDiffPixelRatio: 0.25 });
    await expect(page).toHaveScreenshot('view.png', { maxDiffPixels: 4, maxDiffPixelRatio: 0.25 });
    for (const options of [
      { maxDiffPixels: 3, maxDiffPixelRatio: 1 },
      { maxDiffPixels: 16, maxDiffPixelRatio: 0.249 },
      { maxDiffPixels: 0, maxDiffPixelRatio: 1 },
      { maxDiffPixels: 16, maxDiffPixelRatio: 0 },
    ]) {
      await assert.rejects(expect(page).toHaveScreenshot('view.png', options), /4 pixels \(ratio 0.25/);
    }
  });
});

test('negation uses the selected limit and records diagnostic PNGs on failure', async t => {
  const actualImage = image({ changed: 4 });
  const { page, run, attachments, expected } = await fixture(t, actualImage);
  await run(async () => {
    await expect(page).not.toHaveScreenshot('view.png', { maxDiffPixels: 3 });
    await assert.rejects(expect(page).not.toHaveScreenshot('view.png', { maxDiffPixels: 4, timeout: 50 }), error => {
      assert.match(error.message, /Screenshot comparison failed:\n\n  Expected result should be different/);
      assert.equal(error.matcherResult.pass, true);
      return true;
    });
    assert.deepEqual(attachments, []);
    await assert.rejects(expect(page).toHaveScreenshot('view.png', { maxDiffPixels: 3 }), error => {
      assert.equal(error.matcherResult.attachments.length, 3);
      return true;
    });
  });
  assert.deepEqual(attachments.map(({ name, contentType }) => [name, contentType]), [
    ['view-2-expected.png', 'image/png'], ['view-2-actual.png', 'image/png'], ['view-2-diff.png', 'image/png'],
  ]);
  assert.deepEqual(await readFile(expected), image());
  assert.deepEqual(await readFile(attachments[1].path), actualImage);
  assert.deepEqual((await readFile(attachments[2].path)).subarray(0, 8), signature);
});

test('forwards supported capture options to the page and locator without diff settings', async t => {
  const { page, locator, calls, run } = await fixture(t, image());
  const capture = {
    animations: 'allow', caret: 'initial', mask: [locator], maskColor: '#123456',
    omitBackground: true, scale: 'device', style: '#card { color: red }', timeout: 0,
  };
  const clip = { x: 1, y: 2, width: 3, height: 4 };
  await run(async () => {
    await expect(page).toHaveScreenshot('view.png');
    await expect(page).toHaveScreenshot('view.png', { ...capture, fullPage: true, maxDiffPixels: 0 });
    await expect(page).toHaveScreenshot('view.png', { clip, threshold: 0 });
    await expect(locator).toHaveScreenshot('view.png', { ...capture, maxDiffPixelRatio: 0 });
  });
  const wireCapture = { ...capture, mask: ['#card'] };
  const defaults = { animations: 'disabled', caret: 'hide', scale: 'css' };
  for (const [, , options] of calls) {
    assert.ok(options.timeout >= 0 && options.timeout <= 5000);
    if (options.timeout) delete options.timeout;
  }
  assert.deepEqual(calls, [
    ['capture.screenshot', '', defaults],
    ['capture.screenshot', '', { ...wireCapture, fullPage: true }],
    ['capture.screenshot', '', { ...defaults, clip }],
    ['capture.screenshot', '#card', wireCapture],
  ]);
});

test('rejects invalid comparison and unsupported capture options before capturing', async t => {
  const { page, locator, calls, run } = await fixture(t, image());
  assert.throws(() => expect(page).toHaveScreenshot('view.png', {}, {}), /filename and optional options/);
  await assert.rejects(expect({}).toHaveScreenshot('view.png'), /requires a Page or Locator/);
  for (const options of [null, 1, []]) {
    await assert.rejects(expect(page).toHaveScreenshot('view.png', options), /Expected object/);
  }
  for (const [key, values] of Object.entries({
    threshold: [-1, 1.1, NaN, Infinity, '0', null],
    maxDiffPixelRatio: [-1, 1.1, NaN, Infinity, '0', null],
    maxDiffPixels: [-1, NaN, Infinity, '1', null],
    path: ['somewhere.png'],
    type: ['jpeg'],
    quality: [70],
    unknown: [true],
  })) {
    for (const value of values) {
      await assert.rejects(expect(page).toHaveScreenshot('view.png', { [key]: value }), new RegExp(key));
    }
  }
  await run(async () => {
    await assert.rejects(expect(page).toHaveScreenshot('view.jpg'), /PNG snapshot filename/);
    await assert.rejects(expect(page).toHaveScreenshot(['..', 'view.png']), /snapshot filename/);
    await assert.rejects(expect(locator).toHaveScreenshot('view.png', { fullPage: false }), /element screenshots/);
    await assert.rejects(expect(locator).toHaveScreenshot('view.png', {
      clip: { x: 0, y: 0, width: 1, height: 1 },
    }), /element screenshots/);
    await assert.rejects(expect(page).toHaveScreenshot('view.png', { timeout: NaN }), /finite screenshot.timeout/);
    await assert.rejects(expect(page).toHaveScreenshot('view.png', {
      mask: [{ _selector: '#other', page: () => ({}) }],
    }), /Mask locator must belong to the same page/);
  });
  assert.deepEqual(calls, []);
});

test('diff limits do not allow different image sizes', async t => {
  const { page, run } = await fixture(t, image({ width: 3 }));
  await run(async () => {
    await assert.rejects(expect(page).toHaveScreenshot('view.png', {
      maxDiffPixels: 100, maxDiffPixelRatio: 1,
    }), /Expected an image 4px by 4px, received 3px by 4px/);
  });
});

test('screenshot waits for the expected image and for a stable page', async t => {
  const f = await fixture(t, image());
  const frames = [image({changed:8}), image({changed:4}), image()];
  let shots = 0;
  const page = installCapture({ mainFrame() {} }, async () => frames[Math.min(shots++, frames.length - 1)].toString('base64'));
  await f.run(() => expect(page).toHaveScreenshot('view.png'));
  assert.equal(shots, 4);

  let changed = 0;
  const animated = installCapture({ mainFrame() {} }, async () => image({changed:++changed}).toString('base64'));
  await assert.rejects(f.run(() => expect(animated).toHaveScreenshot('view.png', {timeout:400})), /two consecutive stable screenshots/);
  assert.deepEqual(f.attachments.map(a => a.name), ['view-1-expected.png', 'view-1-previous.png', 'view-1-actual.png', 'view-1-diff.png']);
});

test('grayscale baselines with and without alpha are decoded', async t => {
  const { run, expected } = await fixture(t, image());
  for (const [type, channels] of [[0, 1], [4, 2]]) {
    const header = Buffer.from([0,0,0,4, 0,0,0,4, 8,type,0,0,0]);
    const rows = Buffer.concat(Array.from({length:4}, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(4 * channels, 255)])));
    await writeFile(expected, Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
    await run(async () => {
      expect(image()).toMatchSnapshot('view.png');
      assert.throws(() => expect(image({changed:1})).toMatchSnapshot('view.png'), /1 pixels/);
    });
  }
});

test('unstable captures without a baseline are reported and never written', async t => {
  const f = await fixture(t, image());
  let changed = 0;
  const page = installCapture({ mainFrame() {} }, async () => image({changed:++changed}).toString('base64'));
  const info = {file:f.file, project:{name:'test'}, config:{updateSnapshots:'changed'}, attachments:[], outputPath:() => join(f.file, '..', 'output')};
  await assert.rejects(runWithTestContext({info}, () => expect(page).toHaveScreenshot('new.png', {timeout:400})), error => {
    assert.match(error.message, /two consecutive stable screenshots/);
    assert.match(error.message, /Expect "toHaveScreenshot" with timeout 400ms/);
    assert.match(error.message, /generating new stable screenshot expectation[^]*Timeout 400ms exceeded/);
    return true;
  });
  assert.deepEqual(info.attachments.map(a => a.name), ['new-previous.png', 'new-actual.png', 'new-diff.png']);
  await assert.rejects(readFile(join(f.file + '-snapshots', 'new-test.png')), {code:'ENOENT'});
});

test('an abort signal ends the assertion before and during a capture', async t => {
  const {run, page, calls} = await fixture(t, image());
  await assert.rejects(run(() => expect(page).toHaveScreenshot('view.png', {signal:AbortSignal.abort(Error('early'))})),
    /^Error: The assertion was aborted: early/);
  assert.deepEqual(calls, []);
  const hanging = installCapture({ mainFrame() {} }, () => new Promise(() => {}));
  const controller = new AbortController();
  const result = run(() => expect(hanging).toHaveScreenshot('view.png', {signal:controller.signal}));
  setTimeout(() => controller.abort(Error('stop it')), 20);
  await assert.rejects(result, error => {
    assert.match(error.message, /operation was aborted: stop it/);
    assert.doesNotMatch(error.message, /exceeded/);
    return true;
  });
});

test('an unreadable baseline is reported and kept in update mode', async t => {
  const f = await fixture(t, image());
  await writeFile(f.expected, 'not a png');
  const info = {file:f.file, project:{name:'test'}, config:{updateSnapshots:'changed'}, attachments:[], outputPath:() => join(f.file, '..', 'output')};
  await assert.rejects(runWithTestContext({info}, () => expect(f.page).toHaveScreenshot('view.png')),
    /Failed to re-generate expected\.\n  Could not decode expected image as PNG\./);
  assert.equal(await readFile(f.expected, 'utf8'), 'not a png');
});

test('the configured type names and captures unnamed screenshots', async t => {
  const webp = Buffer.from('RIFF\0\0\0\0WEBPdata', 'latin1');
  const {page, calls, file} = await fixture(t, webp);
  const info = buildTestInfo({scopes:[], annotations:[], title:'view'}, {title:'view', retry:0, file, browserName:'test'});
  info.outputPath = () => join(file, '..', 'output');
  info.project.expect = {toHaveScreenshot:{type:'webp', clip:{x:0, y:0, width:1, height:1}}};
  const path = info.snapshotPath({kind:'screenshot'});
  assert.match(path, /view-1-.*\.webp$/);
  await writeFile(path, webp);
  await runWithTestContext({info}, () => expect(page).toHaveScreenshot());
  assert.equal(calls[0][2].type, 'webp');
  assert.equal(calls[0][2].clip, undefined);
  assert.match(info.snapshotPath({kind:'screenshot'}), /view-2-.*\.webp$/);
  info.project.expect.toHaveScreenshot.type = 'jpeg';
  await assert.rejects(runWithTestContext({info}, () => expect(page).toHaveScreenshot()), /type must be one of "png" or "webp"/);
});

test('attachments belong to the named assertion step', async t => {
  const {page, file} = await fixture(t, image({changed:4}));
  const steps = [], attachments = [];
  const info = {file, project:{name:'test'}, outputPath:() => join(file, '..', 'output'), attachments,
    _reportStep:(category, title) => { const record = {title}; steps.push(record); return {record, end() {}}; }};
  attachments.push = function(...items) {
    (getActiveTestContext().activeStep.names ??= []).push(...items.map(item => item.name));
    return Array.prototype.push.apply(this, items);
  };
  await assert.rejects(runWithTestContext({info}, () => expect(page).toHaveScreenshot({name:'view.png'})), error => {
    assert.match(error.stack, /expect-screenshot\.test\.js/);
    assert.doesNotMatch(error.stack, /client\/expect-screenshot\.js/);
    return true;
  });
  assert.deepEqual(steps, [{title:'Expect "toHaveScreenshot(view.png)"', names:['view-expected.png', 'view-actual.png', 'view-diff.png']}]);
});
