/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// Ported from Playwright 1.66.1, packages/utils/image_tools/{compare,stats,
// imageChannel,colorUtils}.ts. Types were removed, the files were merged and
// the summed-area tables use typed arrays.

const SSIM_RADIUS = 15;
const VARIANCE_RADIUS = 1;
const PADDING = Math.max(SSIM_RADIUS, VARIANCE_RADIUS);

const borders = [[255, 0, 255], [0, 255, 0]];

const blendWithWhite = (c, a) => 255 + (c - 255) * a;

// Blend with white and add a checkered border, so that windows at the edge
// have the same size as all others.
function channels(width, height, data) {
  const w = width + 2 * PADDING, h = height + 2 * PADDING;
  const result = [0, 1, 2].map(() => new Uint8Array(w * h));
  for (let y = 0; y < h; ++y) {
    for (let x = 0; x < w; ++x) {
      const inside = y >= PADDING && y < h - PADDING && x >= PADDING && x < w - PADDING;
      const offset = ((y - PADDING) * width + x - PADDING) * 4;
      const border = borders[(x + y) % 2];
      for (let c = 0; c < 3; ++c)
        result[c][y * w + x] = inside ? blendWithWhite(data[offset + c], data[offset + 3] / 255) : border[c];
    }
  }
  return result;
}

function lab(rgb) {
  const [r, g, b] = rgb.map(value => {
    value /= 255;
    return value > 0.04045 ? ((value + 0.055) / 1.055) ** 2.4 : value / 12.92;
  });
  const [x, y, z] = [
    (r * 0.4124 + g * 0.3576 + b * 0.1805) / 0.950489,
    r * 0.2126 + g * 0.7152 + b * 0.0722,
    (r * 0.0193 + g * 0.1192 + b * 0.9505) / 1.088840,
  ].map(value => value > (6 / 29) ** 3 ? value ** (1 / 3) : value / 3 / (6 / 29) ** 2 + 4 / 29);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

// CIE94 with the "graphic arts" weights. 1.0 is a just-noticeable difference.
function colorDeltaE94(rgb1, rgb2) {
  const [l1, a1, b1] = lab(rgb1), [l2, a2, b2] = lab(rgb2);
  const c1 = Math.sqrt(a1 ** 2 + b1 ** 2), c2 = Math.sqrt(a2 ** 2 + b2 ** 2);
  const deltaC = c1 - c2;
  const deltaH = Math.sqrt(Math.max(0, (a1 - a2) ** 2 + (b1 - b2) ** 2 - deltaC ** 2));
  return Math.sqrt((l1 - l2) ** 2 + (deltaC / (1 + 0.045 * c1)) ** 2 + (deltaH / (1 + 0.015 * c1)) ** 2);
}

// Window sums in constant time.
class Stats {
  constructor(first, second, width) {
    this.width = width;
    const table = value => {
      const sums = new Float64Array(first.length);
      for (let i = 0; i < first.length; ++i) {
        const x = i % width;
        sums[i] = value(i) + (i >= width ? sums[i - width] : 0) + (x ? sums[i - 1] : 0) -
          (x && i >= width ? sums[i - width - 1] : 0);
      }
      return sums;
    };
    this.first = table(i => first[i]);
    this.second = table(i => second[i]);
    this.firstSquared = table(i => first[i] * first[i]);
    this.secondSquared = table(i => second[i] * second[i]);
    this.product = table(i => first[i] * second[i]);
  }

  sum(sums, x, y, radius) {
    // The padding is at least as wide as the radius. Only the row and column
    // before the window can lie outside the image.
    const {width} = this;
    const left = x - radius - 1, top = y - radius - 1, right = x + radius, bottom = y + radius;
    return sums[bottom * width + right] - (top >= 0 ? sums[top * width + right] : 0) -
      (left >= 0 ? sums[bottom * width + left] : 0) + (top >= 0 && left >= 0 ? sums[top * width + left] : 0);
  }

  // Integer sums keep the variance of a flat window at exactly zero.
  covariance(products, a, b, x, y, radius) {
    const count = (2 * radius + 1) ** 2;
    return (this.sum(products, x, y, radius) * count - this.sum(a, x, y, radius) * this.sum(b, x, y, radius)) / count ** 2;
  }

  variance1(x, y, radius) { return this.covariance(this.firstSquared, this.first, this.first, x, y, radius); }
  variance2(x, y, radius) { return this.covariance(this.secondSquared, this.second, this.second, x, y, radius); }

  ssim(x, y) {
    const count = (2 * SSIM_RADIUS + 1) ** 2;
    const mean1 = this.sum(this.first, x, y, SSIM_RADIUS) / count, mean2 = this.sum(this.second, x, y, SSIM_RADIUS) / count;
    const covariance = this.covariance(this.product, this.first, this.second, x, y, SSIM_RADIUS);
    const c1 = (0.01 * 255) ** 2, c2 = (0.03 * 255) ** 2;
    return (2 * mean1 * mean2 + c1) * (2 * covariance + c2) / (mean1 ** 2 + mean2 ** 2 + c1) /
      (this.variance1(x, y, SSIM_RADIUS) + this.variance2(x, y, SSIM_RADIUS) + c2);
  }
}

// Same argument order as pixelmatch. Returns the number of different pixels:
// visible color changes that anti-aliasing does not explain.
export default function compare(expected, actual, diff, width, height, {maxColorDeltaE94 = 1} = {}) {
  const first = channels(width, height, actual), second = channels(width, height, expected);
  const stride = width + 2 * PADDING;
  const total = values => values.reduce((sum, value) => sum + value, 0);
  let stats, count = 0;
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const px = x + PADDING, py = y + PADDING, index = py * stride + px;
      const rgb1 = first.map(channel => channel[index]), rgb2 = second.map(channel => channel[index]);
      let color;
      if (rgb1.every((value, c) => value === rgb2[c]) || colorDeltaE94(rgb1, rgb2) <= maxColorDeltaE94) {
        const gray = blendWithWhite((77 * rgb1[0] + 150 * rgb1[1] + 29 * rgb1[2] + 128) >> 8, 0.1);
        color = [gray, gray, gray];
      } else {
        stats ??= first.map((channel, c) => new Stats(channel, second[c], stride));
        // A flat 3x3 square in either image cannot be anti-aliasing.
        const flat = !total(stats.map(s => s.variance1(px, py, VARIANCE_RADIUS))) ||
          !total(stats.map(s => s.variance2(px, py, VARIANCE_RADIUS)));
        const antialiased = !flat && total(stats.map(s => s.ssim(px, py))) / 3 >= 0.99;
        color = antialiased ? [255, 255, 0] : [255, 0, 0];
        if (!antialiased) ++count;
      }
      diff?.set([...color, 255], (y * width + x) * 4);
    }
  }
  return count;
}
