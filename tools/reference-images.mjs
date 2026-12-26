import comparePixels from '../client/third_party/ssim-cie94.js';
// Image tools for the pinned reference specs. Only the PNG codec is shared
// with the fixture, including its instrumented sync.read and sync.write.
import pixelmatch from '../client/third_party/pixelmatch.js';
import { createRequire } from 'node:module';

// Loading utilsBundle probes the OS on Linux. Defer that until execution
// so read-only discovery needs no additional filesystem permissions.
const require = createRequire(import.meta.url);
function codec() {
  return require('../bench/node_modules/playwright-core/lib/utilsBundle.js').PNG;
}

export class PNG {
  constructor(options) { return new (codec())(options); }
  static get sync() { return codec().sync; }
}

function srgb2xyz(rgb) {
  const [r, g, b] = rgb.map(byte => {
    const v = byte / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return [
    0.4124*r + 0.3576*g + 0.1805*b,
    0.2126*r + 0.7152*g + 0.0722*b,
    0.0193*r + 0.1192*g + 0.9505*b,
  ];
}

function xyz2lab([x, y, z]) {
  const f = t => t > 0.008856 ? Math.cbrt(t) : 7.787*t + 16/116;
  const light = f(y);
  return [116*light - 16, 500*(f(x / 0.950489) - light), 200*(light - f(z / 1.088840))];
}

// CIE94 graphic arts weights use the first color as the reference.
function colorDeltaE94(first, second) {
  const [l, a, b] = xyz2lab(srgb2xyz(first));
  const [m, u, v] = xyz2lab(srgb2xyz(second));
  const chroma = Math.hypot(a, b);
  const dc = chroma - Math.hypot(u, v);
  const hueSquared = Math.max(0, (a-u)**2 + (b-v)**2 - dc**2);
  return Math.sqrt((l-m)**2 + (dc / (1 + 0.045*chroma))**2 + hueSquared / (1 + 0.015*chroma)**2);
}

class ImageChannel {
  constructor(width, height, data) {
    this.width = width;
    this.height = height;
    this.data = data;
  }

  get(x, y) { return this.data[y*this.width + x]; }

  static intoRGB(width, height, rgba, border = 0) {
    const w = width + 2*border, h = height + 2*border;
    return [0, 1, 2].map(c => {
      const data = new Uint8Array(w*h);
      for (let y = 0; y < h; ++y) {
        for (let x = 0; x < w; ++x) {
          const i = y*w + x;
          // A common checkerboard gives edge windows the same sample size.
          if (x < border || y < border || x >= width + border || y >= height + border) {
            data[i] = (x+y+c) % 2 ? 0 : 255;
          } else {
            const p = 4*((y-border)*width + x-border);
            data[i] = 255 - (255-rgba[p+c])*rgba[p+3]/255;
          }
        }
      }
      return new ImageChannel(w, h, data);
    });
  }
}

// Zero top row and left column allow inclusive rectangles at the origin.
class FastStats {
  constructor(a, b) {
    this.stride = a.width + 1;
    this.tables = Array.from({length:5}, () => new Float64Array(this.stride*(a.height+1)));
    for (let y = 0; y < a.height; ++y) {
      const sums = [0, 0, 0, 0, 0];
      for (let x = 0; x < a.width; ++x) {
        const u = a.get(x, y), v = b.get(x, y);
        const values = [u, v, u*u, v*v, u*v];
        const i = (y+1)*this.stride + x+1;
        for (let k = 0; k < values.length; ++k) {
          sums[k] += values[k];
          this.tables[k][i] = sums[k] + this.tables[k][i-this.stride];
        }
      }
    }
  }

  average(k, x, y, right, bottom) {
    const t = this.tables[k], top = y*this.stride, end = (bottom+1)*this.stride;
    return (t[end+right+1] - t[end+x] - t[top+right+1] + t[top+x]) / ((right-x+1)*(bottom-y+1));
  }

  meanC1(...rect) { return this.average(0, ...rect); }
  meanC2(...rect) { return this.average(1, ...rect); }
  varianceC1(...rect) { return this.average(2, ...rect) - this.meanC1(...rect)**2; }
  varianceC2(...rect) { return this.average(3, ...rect) - this.meanC2(...rect)**2; }
  covariance(...rect) { return this.average(4, ...rect) - this.meanC1(...rect)*this.meanC2(...rect); }
}

function ssim(stats, ...rect) {
  const a = stats.meanC1(...rect), b = stats.meanC2(...rect);
  const luminance = (2*a*b + 2.55**2) / (a*a + b*b + 2.55**2);
  return luminance * (2*stats.covariance(...rect) + 7.65**2) /
    (stats.varianceC1(...rect) + stats.varianceC2(...rect) + 7.65**2);
}

function compare(actual, expected, diff, width, height, options) {
  return comparePixels(expected, actual, diff, width, height, options);
}

function getComparator(type) {
  if (type !== 'image/png') throw new Error('Unsupported image type ' + type);
  return (actual, expected, {comparator = 'pixelmatch', threshold = 0.2} = {}) => {
    if (!['pixelmatch', 'ssim-cie94'].includes(comparator))
      throw new Error(`Configuration specifies unknown comparator "${comparator}"`);
    if (actual.equals(expected)) return null;
    const a = PNG.sync.read(actual), b = PNG.sync.read(expected);
    const {width, height} = a;
    if (width !== b.width || height !== b.height)
      return {errorMessage:'Image dimensions are different'};
    const image = new PNG({width, height});
    const count = comparator === 'pixelmatch'
      ? pixelmatch(a.data, b.data, image.data, width, height, {threshold})
      : compare(a.data, b.data, image.data, width, height);
    if (!count) return null;
    let encoded;
    return {errorMessage:`${count} pixels are different`, diff:() => encoded ??= PNG.sync.write(image)};
  };
}

export const utils = {compare, getComparator, ImageChannel, FastStats, ssim, srgb2xyz, xyz2lab, colorDeltaE94};
