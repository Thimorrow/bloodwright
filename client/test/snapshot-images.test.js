import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expect } from '../expect.js';
import { runWithTestContext } from '../test.js';
import ssimCie94 from '../third_party/ssim-cie94.js';

const require = createRequire(new URL('../../bench/package.json', import.meta.url));
const { utils } = require('playwright-core/lib/coreBundle');
const { PNG, jpegjs } = require('playwright-core/lib/utilsBundle');

// An anti-aliased edge of a dark shape, shifted by a fraction of a pixel.
function edge(shift, width = 40, height = 40) {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; ++y) for (let x = 0; x < width; ++x) {
    const value = Math.round(255 * Math.min(1, Math.max(0, x + shift - width / 2 + y / 7)));
    data.fill(value, (y * width + x) * 4, (y * width + x) * 4 + 3);
  }
  return {width, height, data};
}

function solid(width, height, color) {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(color, i);
  return {width, height, data};
}

const encoders = {
  png:image => PNG.sync.write(Object.assign(new PNG({width:image.width, height:image.height}), {data:image.data})),
  jpg:image => jpegjs.encode(image, 100).data,
  webp:image => utils.encodeWebp(image, {lossless:true}),
};

function fixture(t, name, baseline, project = {}) {
  const root = mkdtempSync(join(tmpdir(), 'blood-snapshot-images-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, 'sample.spec.js'), output = join(root, 'test-results');
  mkdirSync(file + '-snapshots');
  writeFileSync(join(file + '-snapshots', name), baseline);
  const info = {titlePath:['image'], file, project:{name:'', ...project}, attachments:[],
    outputPath(...parts) { mkdirSync(output, {recursive:true}); return join(output, ...parts); }};
  return {output, run:body => runWithTestContext({info}, body)};
}

for (const format of ['jpg', 'webp']) {
  test(format + ' snapshots compare decoded pixels', t => {
    const red = encoders[format](solid(8, 6, [255, 0, 0, 255]));
    const blue = encoders[format](solid(8, 6, [0, 0, 255, 255]));
    const name = 'view.' + format, f = fixture(t, name, red);
    // Different bytes with the same content.
    const same = format === 'jpg' ? Buffer.from(jpegjs.encode(solid(8, 6, [255, 0, 0, 255]), 90).data) :
      Buffer.from(utils.encodeWebp(solid(8, 6, [255, 0, 0, 255]), {quality:90}));
    assert.notDeepEqual(same, red);
    f.run(() => {
      expect(same).toMatchSnapshot(name);
      expect(blue).not.toMatchSnapshot(name);
      expect(blue).toMatchSnapshot(name, {maxDiffPixels:48});
      assert.throws(() => expect(blue).toMatchSnapshot(name), error => {
        assert.match(error.message, /48 pixels \(ratio 1\.00 of all image pixels\) are different\./);
        const {diff, actual} = error.matcherResult;
        assert.equal(diff, join(f.output, 'view-3-diff.' + format));
        assert.deepEqual(readFileSync(actual), blue);
        const image = PNG.sync.read(readFileSync(diff));
        assert.deepEqual([image.width, image.height, ...image.data.subarray(0, 4)], [8, 6, 255, 0, 0, 255]);
        return true;
      });
      assert.throws(() => expect(encoders[format](solid(8, 8, [255, 0, 0, 255]))).toMatchSnapshot(name),
        /Expected an image 8px by 6px, received 8px by 8px\./);
      assert.throws(() => expect(Buffer.from('no image')).toMatchSnapshot(name), /Could not decode actual image/);
    });
  });
}

test('the comparator can be selected per call and per project', t => {
  // One step of gray is a pixel difference at threshold 0, but not a visible one.
  const expected = encoders.png(solid(10, 10, [128, 128, 128, 255]));
  const actual = encoders.png(solid(10, 10, [129, 129, 129, 255]));
  const f = fixture(t, 'gray.png', expected);
  f.run(() => {
    expect(actual).toMatchSnapshot('gray.png', {threshold:0, _comparator:'ssim-cie94'});
    expect(actual).toMatchSnapshot({name:'gray.png', threshold:0, _comparator:'ssim-cie94'});
    expect(actual).not.toMatchSnapshot('gray.png', {threshold:0, _comparator:'pixelmatch'});
    expect(actual).not.toMatchSnapshot('gray.png', {threshold:0});
    for (const _comparator of ['other', 'constructor'])
      assert.throws(() => expect(expected).toMatchSnapshot('gray.png', {_comparator}), /unknown comparator/);
  });
  const configured = fixture(t, 'gray.png', expected, {expect:{toMatchSnapshot:{_comparator:'ssim-cie94'}}});
  configured.run(() => {
    expect(actual).toMatchSnapshot('gray.png', {threshold:0});
    expect(actual).not.toMatchSnapshot('gray.png', {threshold:0, _comparator:'pixelmatch'});
  });
});

test('ssim-cie94 agrees with the pinned comparator', () => {
  let seed = 7;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const noisy = ({width, height, data}, amount) => {
    const result = Buffer.from(data);
    for (let i = 0; i < result.length; ++i)
      if (random() < 0.1) result[i] = Math.max(0, Math.min(255, result[i] + Math.round((random() - 0.5) * amount)));
    return {width, height, data:result};
  };
  const pairs = [[edge(0), edge(0.12)], [edge(0), edge(3)], [solid(1, 1, [255, 0, 0, 255]), solid(1, 1, [0, 0, 255, 128])]];
  for (const amount of [4, 40, 400]) pairs.push([edge(0, 37, 23), noisy(edge(0, 37, 23), amount)]);
  const counts = pairs.map(([a, b]) => {
    const ours = Buffer.alloc(a.data.length), theirs = Buffer.alloc(a.data.length);
    const count = ssimCie94(a.data, b.data, ours, a.width, a.height);
    assert.equal(count, utils.compare(a.data, b.data, theirs, a.width, a.height, {maxColorDeltaE94:1}));
    assert.deepEqual(ours, theirs);
    return count;
  });
  assert.equal(counts[0], 0);
  assert.ok(counts[1] > 0);
});
