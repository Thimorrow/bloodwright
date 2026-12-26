import { readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { crc32, inflateSync, deflateSync } from 'node:zlib';
import pixelmatch from './third_party/pixelmatch.js';

const signature = Buffer.from([137,80,78,71,13,10,26,10]);

// Browser screenshots are non-interlaced, 8-bit RGB or RGBA. Decode only
// these formats, with a bound on both the output image and the DEFLATE data.
function decodePNG(bytes) {
  if (!bytes.subarray(0, 8).equals(signature)) throw Error('Expected PNG data');
  let width, height, channels;
  const data = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const kind = bytes.toString('ascii', offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length))
      throw Error('Invalid PNG checksum');
    if (kind === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (!width || !height || width * height > 32_000_000 || body[8] !== 8 ||
          ![2,6].includes(body[9]) || body[10] || body[11] || body[12])
        throw Error('Unsupported PNG format or dimensions');
      channels = body[9] === 2 ? 3 : 4;
    } else if (kind === 'IDAT') data.push(body);
    else if (kind === 'IEND') break;
    offset += 12 + length;
  }
  if (!channels) throw Error('Missing PNG header');
  const stride = width * channels + 1;
  const raw = inflateSync(Buffer.concat(data), {maxOutputLength: stride * height});
  if (raw.length !== stride * height) throw Error('Incomplete PNG');
  const rgba = Buffer.alloc(width * height * 4, 255);
  let target = 0;
  for (let row = 0; row < raw.length; row += stride) {
    const filter = raw[row];
    if (filter > 4) throw Error('Invalid PNG filter');
    for (let i = row + 1; i < row + stride; ++i) {
      const left = i > row + channels ? raw[i - channels] : 0;
      const up = row ? raw[i - stride] : 0;
      const corner = row && i > row + channels ? raw[i - stride - channels] : 0;
      if (filter === 1) raw[i] += left;
      if (filter === 2) raw[i] += up;
      if (filter === 3) raw[i] += (left + up) >> 1;
      if (filter === 4) {
        const a = Math.abs(up - corner), b = Math.abs(left - corner), c = Math.abs(left + up - 2 * corner);
        raw[i] += a <= b && a <= c ? left : b <= c ? up : corner;
      }
      rgba[target++] = raw[i];
      if (channels === 3 && target % 4 === 3) ++target;
    }
  }
  return {width, height, rgba};
}

function pngChunk(name, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(name, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), 8 + data.length);
  return chunk;
}

function encodePNG(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  const row = width * 4;
  const raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; ++y) rgba.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([signature, pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

export async function matchScreenshot(subject, filename, isNot) {
  if (typeof filename !== 'string' || basename(filename) !== filename || !filename.endsWith('.png'))
    throw TypeError('Expected a PNG snapshot filename');
  const {test} = await import('./test.js');
  const info = test.info();
  const stem = basename(filename, '.png');
  const expected = join(info.file + '-snapshots', stem + '-' + info.project.name + '.png');
  const reference = decodePNG(await readFile(expected));
  const image = await subject.screenshot();
  const {width, height, rgba} = decodePNG(image);
  if (width !== reference.width || height !== reference.height)
    throw Error('Expected an image ' + reference.width + 'px by ' + reference.height + 'px, received ' + width + 'px by ' + height + 'px.');
  const difference = Buffer.alloc(rgba.length);
  const count = pixelmatch(reference.rgba, rgba, difference, width, height, {threshold:0.2});
  const pass = count === 0;
  if (pass !== isNot) return;
  const output = info.outputPath ? info.outputPath() : await mkdtemp(join(tmpdir(), 'blood-screenshot-'));
  const actual = join(output, stem + '-actual.png');
  const diff = join(output, stem + '-diff.png');
  await writeFile(actual, image);
  await writeFile(diff, encodePNG(width, height, difference));
  const attachments = [expected, actual, diff].map(path => ({name:basename(path), path, contentType:'image/png'}));
  for (const attachment of attachments) await info.attach(attachment.name, attachment);
  const ratio = (Math.ceil(100 * count / (width * height)) / 100).toFixed(2);
  const target = subject.mainFrame ? 'page' : 'locator';
  const detail = pass ? 'The images are identical.' : count + ' pixels (ratio ' + ratio + ' of all image pixels) are different.';
  const message = 'expect(' + target + ').' + (isNot ? 'not.' : '') + 'toHaveScreenshot(expected) failed\n\n  ' + detail + '\n';
  const error = Error(message);
  error.matcherResult = {actual, expected, diff, attachments, message, name:'toHaveScreenshot', pass, log:['comparing against ' + expected]};
  throw error;
}
