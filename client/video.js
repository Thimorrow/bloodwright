// Encoder settings, frame timing and the Matroska input stream follow
// Playwright 1.66.1 (videoRecorder.ts, screencast.ts and ebml.ts).
// Copyright (c) Microsoft Corporation. Apache-2.0, see tools/PLAYWRIGHT-LICENSE.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { copyFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_FPS = 25;
// Encoding is realtime. Only a stuck process needs longer after its input ends.
const STOP_TIMEOUT = 30000;

export function ffmpegPath() {
  const name = process.platform === 'darwin' ? 'ffmpeg-mac' : 'ffmpeg-linux';
  const path = process.env.BLOOD_FFMPEG ||
    fileURLToPath(new URL('../.reference/browsers/ffmpeg-1013/' + name, import.meta.url));
  try { accessSync(path, constants.X_OK); }
  catch (cause) {
    throw Error('Video recording requires the ffmpeg build of Playwright 1.66.1. Executable doesn\'t exist at ' + path +
      '. Run ./pw install or set BLOOD_FFMPEG.', {cause});
  }
  return path;
}

function dimensions(size, name) {
  for (const key of ['width', 'height'])
    if (!Number.isInteger(size?.[key]) || size[key] < 2) throw TypeError(`Expected ${name}.${key} to be an integer of at least 2`);
  return {width:size.width, height:size.height};
}

// ffmpeg's pad and crop filters round yuv420p frames down to even sizes.
const even = ({width, height}) => ({width:width & ~1, height:height & ~1});

function scaledViewport(viewport) {
  const {width, height} = viewport ?? {width:800, height:600};
  const scale = Math.min(1, 800 / Math.max(width, height));
  return even({width:Math.floor(width * scale), height:Math.floor(height * scale)});
}

const id = hex => Buffer.from(hex, 'hex');

function vint(value) {
  let length = 1;
  while (value >= 2 ** (7 * length) - 1) ++length;
  const buffer = uint(value, length);
  buffer[0] |= 1 << (8 - length);
  return buffer;
}

function uint(value, length = 1) {
  while (value >= 2 ** (8 * length)) ++length;
  const buffer = Buffer.alloc(length);
  for (let i = length - 1; i >= 0; --i, value = Math.floor(value / 256)) buffer[i] = value % 256;
  return buffer;
}

const element = (name, ...payload) => {
  const data = Buffer.concat(payload);
  return Buffer.concat([id(name), vint(data.length), data]);
};

// One live MJPEG track with timestamps in milliseconds. ffmpeg takes the frame
// timing from this stream and repeats frames for a constant output rate.
const streamHeader = () => Buffer.concat([
  element('1A45DFA3', element('4286', uint(1)), element('42F7', uint(1)), element('42F2', uint(4)),
    element('42F3', uint(8)), element('4282', Buffer.from('matroska')), element('4287', uint(4)), element('4285', uint(2))),
  id('18538067'), id('01ffffffffffffff'),
  element('1549A966', element('2AD7B1', uint(1000000)), element('4D80', Buffer.from('playwright')), element('5741', Buffer.from('playwright'))),
  // The decoder reads the real dimensions from each frame.
  element('1654AE6B', element('AE', element('D7', uint(1)), element('73C5', uint(1)), element('83', uint(1)), element('9C', uint(0)),
    element('86', Buffer.from('V_MJPEG')), element('E0', element('B0', uint(1)), element('BA', uint(1))))),
]);

// Every frame is a keyframe in its own cluster. The caller appends the JPEG.
function clusterHeader(timestamp, length) {
  const time = element('E7', uint(timestamp));
  const block = Buffer.concat([id('A3'), vint(4 + length), id('81000080')]);
  return Buffer.concat([id('1F43B675'), vint(time.length + block.length + length), time, block]);
}

// A plain white 4:2:0 baseline JPEG. Only the first block has a coefficient,
// each of the others is one bit for "no change" and one for "end of block".
function whiteImage(width, height) {
  const segment = (marker, ...data) => {
    const body = Buffer.concat(data.map(part => Buffer.from(part)));
    return Buffer.concat([id('ff' + marker), Buffer.from([(body.length + 2) >> 8, (body.length + 2) & 255]), body]);
  };
  const lengths = (...counts) => Buffer.concat([Buffer.from(counts)], 16);
  const bits = 10 + 2 * (6 * Math.ceil(width / 16) * Math.ceil(height / 16) - 1);
  const scan = Buffer.alloc(Math.ceil(bits / 8));
  scan[0] = 0b10111111;
  scan[1] = 0b10000000;
  scan[scan.length - 1] |= (1 << (scan.length * 8 - bits)) - 1;
  return Buffer.concat([
    id('ffd8'),
    segment('db', [0], Buffer.alloc(64, 8)),
    segment('c0', [8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]),
    segment('c4', [0x00], lengths(1, 1), [0, 7]),
    segment('c4', [0x10], lengths(1), [0]),
    segment('da', [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]),
    scan, id('ffd9'),
  ]);
}

function encoderArguments({width, height}, fps, created, file) {
  // Bitrate and threads scale with the pixel rate, starting at 800x450 and 25 fps.
  const scale = Math.max(1, width * height * fps / (800 * 450 * DEFAULT_FPS));
  const threads = Math.min(8, Math.ceil(scale / 4));
  return [
    '-loglevel', 'error', '-f', 'matroska', '-fpsprobesize', '0', '-probesize', '32', '-analyzeduration', '0',
    '-i', 'pipe:0', '-y', '-an', '-r', String(fps), '-c:v', 'libvpx-vp9', '-qmin', '0', '-qmax', '50', '-crf', '8',
    '-deadline', 'realtime', '-cpu-used', '8', '-lag-in-frames', '0', '-b:v', Math.round(scale * 1000) + 'k',
    '-threads', String(threads), '-tile-columns', String(Math.ceil(Math.log2(threads))), '-row-mt', '1',
    '-vf', `pad=${width}:${height}:0:0:gray,crop=${width}:${height}:0:0`,
    '-metadata', 'creation_time=' + new Date(created).toISOString(), file,
  ];
}

// One ffmpeg process per page. It reads only from its input pipe, so it ends
// on its own when this process dies, even through SIGKILL.
class Encoder {
  #child;
  #exited;
  #errors = '';
  #created = Date.now();
  #last;
  #lastWrite = 0;
  #stopped = false;

  constructor({ffmpeg, size, fps}, file) {
    this.size = size;
    // A separate process group keeps Ctrl+C from truncating the file.
    const child = this.#child = spawn(ffmpeg, encoderArguments(size, fps, this.#created, file),
      {stdio:['pipe', 'ignore', 'pipe'], detached:true});
    this.#exited = new Promise(done => {
      child.once('error', error => done(error.message));
      child.once('close', (code, signal) => done(code === 0 ? '' : 'ffmpeg exited with ' + (signal ?? 'code ' + code)));
    });
    child.stderr.on('data', data => { this.#errors = (this.#errors + data).slice(-2000); });
    // A failed write is reported through the exit status.
    child.stdin.on('error', () => {});
    child.stdin.write(streamHeader());
  }

  write(image, timestamp) {
    if (this.#stopped) return;
    this.#emit(image, timestamp);
    this.#last = {image, timestamp};
    this.#lastWrite = performance.now();
  }

  #emit(image, timestamp) {
    this.#child.stdin.write(clusterHeader(Math.max(0, Math.round(timestamp - this.#created)), image.length));
    this.#child.stdin.write(image);
  }

  async stop() {
    // ffmpeg creates no file without input.
    if (!this.#last) this.write(whiteImage(this.size.width, this.size.height), Date.now());
    // Show the last frame until now, and for one second at least.
    this.#emit(this.#last.image, this.#last.timestamp + Math.max(performance.now() - this.#lastWrite, 1000));
    this.#stopped = true;
    this.#last = undefined;
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill('SIGKILL'), STOP_TIMEOUT);
    const failure = await this.#exited;
    clearTimeout(timer);
    if (failure) throw Error('Video recording failed: ' + [failure, this.#errors.trim()].filter(Boolean).join('\n'));
  }
}

class Video {
  #path;
  #encoder;
  #clockOffset;
  #failure;
  #deleted = false;
  #finish;
  #recorded = Promise.withResolvers();
  #saves = [];
  #disconnected;

  #remote;

  constructor(settings, disconnected, remote = false) {
    this._name = 'page@' + randomUUID().replaceAll('-', '');
    this.#path = join(settings.dir, this._name + '.webm');
    this.#remote = remote;
    this.#disconnected = disconnected;
    this.#encoder = new Encoder(settings, this.#path);
  }

  _frame({timestamp, data}, monotonic) {
    let time = timestamp * 1000 || Date.now();
    // Anchor a monotonic clock to the wall clock at the first frame.
    if (monotonic) time = timestamp * 1000 + (this.#clockOffset ??= Date.now() - timestamp * 1000);
    this.#encoder.write(Buffer.from(data, 'base64'), time);
  }

  _finish() {
    return this.#finish ??= (async () => {
      try { await this.#encoder.stop(); }
      catch (error) {
        this.#failure = error;
        // Nobody has to ask for the file. Closing the page still succeeds.
        process.emitWarning(error.message);
      }
      this.#encoder = undefined;
      this.#recorded.resolve();
      // Finish pending copies before the page closes or the file is deleted.
      await Promise.allSettled(this.#saves);
    })();
  }

  async path() {
    if (this.#remote) throw Error('Path is not available when connecting remotely. Use saveAs() to save a local copy.');
    return this.#path;
  }

  async saveAs(path) {
    if (typeof path !== 'string' || !path) throw TypeError('Expected a non-empty path');
    if (this.#deleted) throw Error('File already deleted. Save before deleting.');
    if (this.#disconnected()) throw Error('Target page, context or browser has been closed');
    const target = resolve(path);
    const save = this.#recorded.promise.then(async () => {
      if (this.#failure) throw this.#failure;
      await mkdir(dirname(target), {recursive:true});
      await copyFile(this.#path, target);
    });
    this.#saves.push(save);
    return save;
  }

  // Unlike saveAs(), this also cleans up after the browser has gone.
  async delete() {
    await this.#recorded.promise;
    await Promise.allSettled(this.#saves);
    this.#deleted = true;
    await rm(this.#path, {force:true});
  }
}

// The recordings of one browser. The driver only has this object once a
// context has asked for recordVideo.
export class Videos {
  #driver;
  #settings = new Map();
  #active = new Map();
  // Recordings which page.screencast.start() owns.
  #manual = new Set();
  #temporary;
  #disconnected = false;
  #remote;

  constructor(driver, remote = false) { this.#driver = driver; this.#remote = remote; }

  // Validate everything before the browser creates a context.
  configure({dir, size, fps, showActions, ...unknown}, viewport, artifactsDir, encoder) {
    if (showActions !== undefined || Object.keys(unknown).length)
      throw Error('Unsupported recordVideo option ' + (showActions === undefined ? Object.keys(unknown)[0] : 'showActions'));
    if (dir !== undefined && typeof dir !== 'string') throw TypeError('recordVideo.dir must be a string');
    if (fps !== undefined && !(Number.isFinite(fps) && fps > 0))
      throw Error('"recordVideo.fps" must be a positive number, got ' + fps);
    const fixed = size === undefined ? undefined : dimensions(size, 'recordVideo.size');
    const ffmpeg = encoder?.path ?? ffmpegPath();
    dir ||= artifactsDir;
    const directory = dir ? resolve(dir) : this.#temporary ??= mkdtempSync(join(tmpdir(), 'blood-videos-'));
    mkdirSync(directory, {recursive:true});
    const screencast = fixed ? even(fixed) : scaledViewport(viewport);
    const key = randomUUID();
    this.#settings.set(key, {ffmpeg, dir:directory, size:fixed ?? screencast, fps:fps ?? DEFAULT_FPS});
    return {key, ...screencast, maxFramesInFlight:fps > 30 ? 10 : 5};
  }

  receive(event) {
    if (event.event === 'frame') this.#active.get(event.page)?.video._frame(event, this.#driver.engine !== 'chromium');
    else if (this.#settings.has(event.key)) {
      const video = new Video(this.#settings.get(event.key), () => this.#disconnected, this.#remote);
      this.#active.set(event.page, {key:event.key, video});
    }
  }

  of(page) { return this.#active.get(page)?.video; }

  // page.screencast.start() records through the settings made by configure().
  // It feeds the frames itself and finishes the video.
  claim(key) {
    const settings = this.#settings.get(key);
    this.#settings.delete(key);
    return {
      dir:settings.dir,
      record:() => {
        const video = new Video(settings, () => this.#disconnected, this.#remote);
        this.#manual.add(video);
        return video;
      },
    };
  }

  async finishPage(page) {
    await this.of(page)?._finish();
    this.#active.delete(page);
  }

  // Includes pages of the context which closed themselves a moment ago.
  async finish(key) {
    await Promise.all([...this.#active].map(([page, entry]) => entry.key === key && this.finishPage(page)));
  }

  release(key) {
    this.#settings.delete(key);
    return this.finish(key);
  }

  disconnect() {
    this.#disconnected = true;
    this.close().catch(error => process.emitWarning(error.message));
  }

  async close() {
    await Promise.all([...this.#active.keys()].map(page => this.finishPage(page)));
    await Promise.all([...this.#manual].map(video => video._finish()));
    this.#manual.clear();
    if (this.#temporary) rmSync(this.#temporary, {recursive:true, force:true});
    this.#temporary = undefined;
  }
}
