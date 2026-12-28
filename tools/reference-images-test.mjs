import assert from 'node:assert/strict';
import test from 'node:test';
import { PNG, utils } from './reference-images.mjs';

test('transparent RGB is invisible and a flat-region change is marked red', () => {
  const expected = Buffer.alloc(36, 255);
  const actual = Buffer.from(expected);
  actual.fill(0, 0, 4);
  actual.set([255, 0, 0, 255], 16);
  const diff = Buffer.alloc(36);
  assert.equal(utils.compare(actual, expected, diff, 3, 3), 1);
  assert.deepEqual([...diff.subarray(0, 4)], [255, 255, 255, 255]);
  assert.deepEqual([...diff.subarray(16, 20)], [255, 0, 0, 255]);
  assert.equal(utils.compare(actual, expected, null, 3, 3, {maxColorDeltaE94:100}), 0);
});

test('inclusive windows preserve negative covariance and unit self-similarity', () => {
  const a = new utils.ImageChannel(3, 2, Uint8Array.of(9, 9, 9, 9, 1, 3));
  const b = new utils.ImageChannel(3, 2, Uint8Array.of(0, 0, 0, 0, 3, 1));
  assert.equal(new utils.FastStats(a, b).covariance(1, 1, 2, 1), -1);
  assert.equal(utils.ssim(new utils.FastStats(a, a), 0, 0, 2, 1), 1);
});

test('PNG comparisons validate options before decoding and memoize a readable diff', () => {
  const compare = utils.getComparator('image/png');
  const bytes = Buffer.from('invalid');
  assert.equal(compare(bytes, Buffer.from(bytes)), null);
  assert.throws(() => compare(bytes, bytes, {comparator:'other'}), /unknown comparator/);
  const image = new PNG({width:3, height:3});
  image.data.fill(255);
  const white = PNG.sync.write(image);
  image.data.fill(0, 16, 19);
  const result = compare(PNG.sync.write(image), white, {comparator:'ssim-cie94'});
  const diff = result.diff();
  assert.equal(result.diff(), diff);
  assert.deepEqual([...PNG.sync.read(diff).data.subarray(16, 20)], [255, 0, 0, 255]);
});
