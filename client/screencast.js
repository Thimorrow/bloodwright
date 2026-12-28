import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { attachPage } from './coverage.js';

// Runs in the utility world of the main frame, so the page's own globals are
// neither read nor changed. Every call carries the complete state. A repeated
// or late call after a navigation therefore cannot add an overlay twice.
function render({overlays, visible, open}) {
  const key = '__blood_overlays__';
  let state = globalThis[key];
  if (!state && !overlays.length) return true;
  const create = name => document.createElementNS('http://www.w3.org/1999/xhtml', name);
  // Set styles through the CSSOM, which a page's style-src policy permits.
  const style = (element, values) => {
    for (const [name, value] of Object.entries(values)) element.style.setProperty(name, value, 'important');
  };
  if (!state) {
    const glass = create('x-pw-glass');
    glass.setAttribute('popover', 'manual');
    style(glass, {position:'fixed', inset:'0', width:'100%', height:'100%', 'max-width':'none', 'max-height':'none',
      margin:'0', padding:'0', border:'none', overflow:'visible', 'pointer-events':'none', display:'flex',
      background:'transparent', color:'#333', 'color-scheme':'light', direction:'ltr',
      font:'13px system-ui, Ubuntu, "Droid Sans", sans-serif'});
    const container = create('x-pw-user-overlays');
    style(container, {position:'absolute', inset:'0'});
    glass.attachShadow({mode:open ? 'open' : 'closed'}).append(container);
    state = {glass, container, elements:new Map(), timer:undefined, observer:undefined};
    Object.defineProperty(globalThis, key, {configurable:true, value:state});
    // Dialogs and popovers opened later paint above the glass. document.open()
    // can also remove it. Put it back on top while there is something to show.
    state.raise = () => {
      const root = document.documentElement;
      if (!root) return false;
      if (glass.parentNode !== root || glass.nextElementSibling) root.append(glass);
      try { glass.hidePopover(); glass.showPopover(); } catch {}
      return true;
    };
    state.tick = () => {
      state.raise();
      state.timer = setTimeout(state.tick, 500);
    };
  }
  const {glass, container, elements} = state;
  const wanted = new Set(overlays.map(([id]) => id));
  for (const [id, element] of elements) {
    if (wanted.has(id)) continue;
    element.remove();
    elements.delete(id);
  }
  for (const [id, html] of overlays) {
    if (elements.has(id)) continue;
    // Template content is inert. Nothing loads or runs before the cleanup.
    const template = create('template');
    template.innerHTML = html;
    for (const script of template.content.querySelectorAll('script')) script.remove();
    for (const node of template.content.querySelectorAll('*')) {
      for (const {name} of [...node.attributes])
        if (/^on/i.test(name)) node.removeAttribute(name);
    }
    const element = create('div');
    element.className = 'x-pw-user-overlay';
    style(element, {position:'absolute', inset:'0'});
    element.append(template.content);
    elements.set(id, element);
    container.append(element);
  }
  style(container, {display:visible && elements.size ? 'block' : 'none'});
  clearTimeout(state.timer);
  state.observer?.disconnect();
  state.timer = state.observer = undefined;
  if (!elements.size) {
    glass.remove();
    return true;
  }
  if (!state.raise()) {
    // The document has committed, but its parser has not created <html> yet.
    state.observer = new MutationObserver(() => { if (state.raise()) state.observer.disconnect(); });
    state.observer.observe(document, {childList:true});
  }
  state.timer = setTimeout(state.tick, 500);
  return true;
}

const CLOSED = 'Target page, context or browser has been closed';
const DEFAULT_FPS = 25;
const MP4_UNSUPPORTED = 'Recording mp4 video is not supported in this browser';

// Scales a frame to fit, in the utility world. It uses no typed arrays, which
// that world of Firefox cannot read.
async function fit({data, width, height, quality}) {
  const binary = atob(data);
  const view = new DataView(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) view.setUint8(i, binary.charCodeAt(i));
  const bitmap = await createImageBitmap(new Blob([view], {type:'image/jpeg'}));
  const scale = Math.min(1, width / bitmap.width, height / bitmap.height);
  const w = Math.max(1, Math.floor(bitmap.width * scale));
  const h = Math.max(1, Math.floor(bitmap.height * scale));
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    const url = canvas.toDataURL('image/jpeg', quality / 100);
    return url.slice(url.indexOf(',') + 1);
  }
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const blob = await canvas.convertToBlob({type:'image/jpeg', quality:quality / 100});
  const reader = new FileReader();
  await new Promise((resolve, reject) => {
    reader.onload = resolve;
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
  return reader.result.slice(reader.result.indexOf(',') + 1);
}

// Width and height of the first start-of-frame segment.
function jpegSize(buffer) {
  for (let i = 2; i + 8 < buffer.length && buffer[i] === 0xff; i += 2 + buffer.readUInt16BE(i + 2))
    if (buffer[i + 1] >= 0xc0 && buffer[i + 1] <= 0xc3) return {width:buffer.readUInt16BE(i + 7), height:buffer.readUInt16BE(i + 5)};
}

function startOptions(options, viewport) {
  if (options === null || typeof options !== 'object') throw TypeError('screencast.start: expected options to be an object');
  const {onFrame, size, quality = 90, fps, path} = options;
  if (onFrame !== undefined && typeof onFrame !== 'function') throw TypeError('screencast.start: expected onFrame to be a function');
  if (path !== undefined && (typeof path !== 'string' || !path)) throw TypeError('screencast.start: expected path to be a non-empty string');
  if (!Number.isInteger(quality) || quality < 0 || quality > 100)
    throw TypeError('screencast.start: expected quality to be an integer between 0 and 100');
  if (fps !== undefined && !(Number.isFinite(fps) && fps > 0)) throw Error('"fps" must be a positive number, got ' + fps);
  for (const key of size === undefined ? [] : ['width', 'height'])
    if (!Number.isInteger(size?.[key]) || size[key] < 2)
      throw TypeError(`screencast.start: expected size.${key} to be an integer of at least 2`);
  let {width, height} = size ?? viewport ?? {width:800, height:600};
  if (!size) {
    const scale = Math.min(1, 800 / Math.max(width, height));
    width = Math.floor(width * scale);
    height = Math.floor(height * scale);
  }
  // ffmpeg rounds yuv420p frames down to even sizes.
  return {onFrame, quality, fps, path, size:{width:width & ~1, height:height & ~1}, sized:size !== undefined};
}

// Calls onFrame for one frame at a time, then releases the frame.
function frameQueue(onFrame) {
  const waiting = [];
  let busy = false, stopped = false;
  async function drain() {
    busy = true;
    while (waiting.length && !stopped) {
      const {frame, release} = waiting.shift();
      try { await onFrame(frame); }
      catch (error) { process.emitWarning('screencast onFrame failed: ' + (error?.message ?? error)); }
      release?.();
    }
    busy = false;
  }
  return {
    get busy() { return busy; },
    push(data, timestamp, viewport, release) {
      if (stopped) return;
      const frame = {data, buffer:data, timestamp, viewportWidth:viewport.width, viewportHeight:viewport.height};
      waiting.push({frame, release});
      if (!busy) void drain();
    },
    // A pending callback must not delay stop().
    stop() { stopped = true; waiting.length = 0; },
  };
}

// Chromium's own screencast, on a session of this recording. It does not
// disturb the stream of recordVideo. A frame is acknowledged after onFrame,
// which makes the browser wait. A video needs every frame at once, so then a
// slow onFrame misses frames instead.
async function nativeCapture(session, {size, quality, fps}, queue, video) {
  session.on('Page.screencastFrame', ({data, metadata, sessionId}) => {
    const ack = () => { session.send('Page.screencastFrameAck', {sessionId}).catch(() => {}); };
    video?._frame({data, timestamp:metadata.timestamp}, false);
    if (video) ack();
    if (!queue || (video && queue.busy)) { if (!video) ack(); return; }
    queue.push(Buffer.from(data, 'base64'), Math.round(metadata.timestamp * 1000),
      {width:metadata.deviceWidth, height:metadata.deviceHeight}, video ? undefined : ack);
  });
  // A page which closes itself ends the session. Complete its video then.
  session.on('close', () => { queue?.stop(); void video?._finish(); });
  await session.send('Page.startScreencast', {format:'jpeg', quality, maxWidth:size.width, maxHeight:size.height,
    maxFramesInFlight:fps > 30 ? 10 : 5});
  return {async stop() {
    // Frames sent before this reply arrive before it.
    await session.send('Page.stopScreencast').catch(() => {});
    await new Promise(setImmediate);
    queue?.stop();
    await session.detach().catch(() => {});
  }};
}

// The client has no screencast protocol for Firefox and WebKit, so poll
// screenshots there and pass on those which changed.
function screenshotCapture(page, {size, quality, fps = DEFAULT_FPS}, queue, video) {
  let stopping = false, wake, last, delivered;
  async function capture() {
    const image = await page.screenshot({type:'jpeg', quality, scale:'css', caret:'initial', timeout:5000});
    const timestamp = Date.now();
    const changed = !last?.equals(image);
    const actual = jpegSize(image);
    const viewport = page.viewportSize() ?? actual;
    let data = delivered?.data;
    if (changed) {
      data = image;
      if (actual.width > size.width || actual.height > size.height) {
        // A frame of the wrong size is better than none.
        try {
          const arg = {data:image.toString('base64'), ...size, quality};
          const scaled = page._driver.engine === 'webkit'
            ? await page.evaluate(fit, arg)
            : await page._utilityEvaluate(page.mainFrame(), '(' + fit + ')(' + JSON.stringify(arg) + ')');
          if (typeof scaled === 'string' && scaled) data = Buffer.from(scaled, 'base64');
        } catch (error) { if (page.isClosed() || page._closing) throw error; }
      }
      last = image;
      delivered = {data, sent:false};
      video?._frame({data:data.toString('base64'), timestamp:timestamp / 1000}, false);
    }
    // A busy callback gets the latest image once it is done.
    if (queue && !queue.busy && !delivered.sent) {
      delivered.sent = true;
      queue.push(data, timestamp, viewport);
    }
  }
  const loop = (async () => {
    for (;;) {
      const final = stopping;
      const started = performance.now();
      // A screenshot can fail during a navigation. The next one succeeds.
      try { await capture(); } catch {}
      if (final || page.isClosed() || page._closing) return;
      if (!stopping) await new Promise(resolve => {
        const timer = setTimeout(resolve, Math.max(10, 1000 / fps - (performance.now() - started)));
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  })();
  return {async stop() {
    // One more screenshot shows the state at the time of stop().
    stopping = true;
    wake?.();
    await loop;
    queue?.stop();
  }};
}

// Chromium encodes mp4 itself. Copy its stream to the file while recording.
async function mp4Recording(session, {size, sized, fps = DEFAULT_FPS}, directory) {
  let stream;
  try {
    ({stream} = await session.send('Page.startScreenRecording',
      {maxWidth:sized ? size.width : 800, maxHeight:sized ? size.height : 800, frameRate:fps}));
  } catch (cause) {
    await session.detach().catch(() => {});
    throw Error(MP4_UNSUPPORTED, {cause});
  }
  const output = join(directory, randomUUID() + '.mp4');
  const stopRequested = Promise.withResolvers();
  const done = (async () => {
    const file = await open(output, 'w');
    try {
      for (let stopped = false;;) {
        const response = await session.send('IO.read', {handle:stream}).catch(error => {
          // Reading fails until Chromium has written the first fragment.
          if (stopped || !error.message.includes('Read failed')) throw error;
          return {data:'', eof:true};
        });
        if (response.data) await file.write(Buffer.from(response.data, response.base64Encoded ? 'base64' : 'utf8'));
        if (!response.eof) continue;
        if (stopped) return;
        let timer;
        stopped = await Promise.race([stopRequested.promise.then(() => true),
          new Promise(resolve => { timer = setTimeout(resolve, 1000, false); })]);
        clearTimeout(timer);
        if (stopped) await session.send('Page.stopScreenRecording').catch(() => {});
      }
    } finally {
      await file.close();
      await session.send('IO.close', {handle:stream}).catch(() => {});
      await session.detach().catch(() => {});
    }
  })();
  done.catch(() => {});
  return {
    stop() { stopRequested.resolve(); return done; },
    async saveAs(path) {
      await mkdir(dirname(path), {recursive:true});
      await copyFile(output, path);
    },
  };
}

async function openRecording(page, options) {
  const {path, onFrame, size, fps} = options;
  const chromium = page._driver.engine === 'chromium';
  const mp4 = path?.toLowerCase().endsWith('.mp4');
  if (mp4 && !chromium) throw Error(MP4_UNSUPPORTED);
  let store;
  if (path) {
    // The browser knows the artifacts directory and owns the recordings.
    await page._context._browser._ensureVideos();
    const {key} = page._context._browser._recordVideo({size, ...(fps === undefined ? {} : {fps})}, page.viewportSize());
    store = page._driver.videos.claim(key);
  }
  const queue = onFrame && frameQueue(onFrame);
  const recording = mp4 ? await mp4Recording(await attachPage(page), options, store.dir) : undefined;
  let video, capture;
  try {
    if (path && !mp4) video = store.record();
    if (queue || video) capture = chromium
      ? await nativeCapture(await attachPage(page), options, queue, video)
      : screenshotCapture(page, options, queue, video);
  } catch (error) {
    await recording?.stop().catch(() => {});
    await video?._finish();
    throw error;
  }
  let finished;
  return {
    // Ends capture and completes the files. Only save() copies to the path.
    finish:() => finished ??= (async () => {
      await capture?.stop();
      await video?._finish();
      await recording?.stop();
    })(),
    async save() {
      if (path) await (recording ?? video).saveAs(resolve(path));
    },
  };
}

const contextLost = error =>
  /context was destroyed|cannot find (?:execution )?context|execution context|target navigated|Frame was detached/i.test(error?.message);

export class Screencast {
  #page;
  #overlays = new Map();
  #hidden = false;
  #suspended = 0;
  // The running recording, as a promise from the moment start() is called.
  #recording;
  #hooked = false;

  constructor(page) { this.#page = page; }

  async start(options = {}) {
    const page = this.#page;
    if (this.#recording) throw Error('Screencast is already started');
    if (page.isClosed() || page._closing) throw Error(CLOSED);
    const settings = startOptions(options, page.viewportSize());
    this.#hookClose();
    const recording = this.#recording = openRecording(page, settings);
    try { await recording; }
    catch (error) {
      if (this.#recording === recording) this.#recording = undefined;
      throw error;
    }
    const dispose = async () => {
      if (this.#recording !== recording) return;
      try { await this.stop(); }
      catch (error) { if (!page.isClosed() && !page._closing) throw error; }
    };
    return {dispose, [Symbol.asyncDispose]:dispose};
  }

  async stop() {
    const pending = this.#recording;
    if (!pending) return;
    this.#recording = undefined;
    const closed = this.#page.isClosed() || this.#page._closing;
    const recording = await pending;
    await recording.finish();
    if (closed) throw Error('screencast.stop: ' + CLOSED);
    await recording.save();
  }

  // Closing completes a running recording while the page still exists.
  #hookClose() {
    if (this.#hooked) return;
    this.#hooked = true;
    for (const target of [this.#page, this.#page.context()]) {
      const close = target.close;
      Object.defineProperty(target, 'close', {configurable:true, writable:true, value:(...args) => {
        // A beforeunload handler can keep the page open.
        if (!this.#recording || args[0]?.runBeforeUnload) return close.apply(target, args);
        return this.#recording.then(recording => recording.finish())
          .catch(error => process.emitWarning('screencast: ' + error.message))
          .then(() => close.apply(target, args));
      }});
    }
  }

  async showChapter(title, options = {}) {
    if (typeof title !== 'string') throw TypeError('screencast.showChapter: expected title to be a string');
    const {description, duration = 2000} = options ?? {};
    if (description !== undefined && typeof description !== 'string')
      throw TypeError('screencast.showChapter: expected description to be a string');
    const escape = text => text.replace(/[&<>"]/g, character => '&#' + character.charCodeAt(0) + ';');
    const overlay = await this.showOverlay('<div style="position:absolute;inset:0;display:flex;align-items:center;' +
      'justify-content:center;background:rgba(0,0,0,.4)"><div style="max-width:80%;padding:24px 32px;border-radius:12px;' +
      'background:rgba(0,0,0,.85);color:white;text-align:center;font-family:sans-serif">' +
      '<div style="font-size:28px;font-weight:600">' + escape(title) + '</div>' +
      (description ? '<div style="font-size:16px;margin-top:8px">' + escape(description) + '</div>' : '') +
      '</div></div>', {duration});
    await overlay.dispose();
  }

  // The state is read when the command is queued, so the last one sent wins.
  async #render() {
    const page = this.#page;
    for (let attempt = 0;; attempt++) {
      const state = {overlays:[...this.#overlays], visible:!this.#hidden && !this.#suspended,
        open:process.env.BLOOD_UPSTREAM_REFERENCE === '1' || !!process.env.BLOOD_INLINE_PROJECT};
      try { return await page._utilityEvaluate(page.mainFrame(), '(' + render + ')(' + JSON.stringify(state) + ')'); }
      catch (error) {
        // The replacement document gets the overlays from _restore().
        if (!contextLost(error) || page._closing || page.isClosed()) throw error;
        if (attempt === 3) return;
      }
    }
  }

  // A new document starts empty. Never block event handling on the browser.
  _restore() {
    if (!this.#overlays.size) return;
    this.#page._driver.outsideRoute(() => this.#render()).catch(() => {});
  }

  async #remove(id) {
    if (!this.#overlays.delete(id) || this.#page._closing || this.#page.isClosed()) return;
    try { await this.#render(); }
    catch (error) { if (!this.#page._closing && !this.#page.isClosed()) throw error; }
  }

  async showOverlay(html, options = {}) {
    if (typeof html !== 'string') throw TypeError('screencast.showOverlay: expected html to be a string');
    const {duration} = options ?? {};
    if (duration !== undefined && (!Number.isFinite(duration) || duration < 0))
      throw TypeError('screencast.showOverlay: expected duration to be a non-negative finite number');
    const id = randomUUID();
    this.#overlays.set(id, html);
    try { await this.#render(); }
    catch (error) { this.#overlays.delete(id); throw error; }
    const dispose = () => this.#remove(id);
    if (duration) {
      await new Promise(resolve => setTimeout(resolve, duration));
      await dispose();
    }
    return {dispose, [Symbol.asyncDispose]:dispose};
  }

  async #setHidden(hidden) {
    // As in Playwright, this only affects a page that has overlays.
    if (!this.#overlays.size) return;
    this.#hidden = hidden;
    await this.#render();
  }
  showOverlays() { return this.#setHidden(false); }
  hideOverlays() { return this.#setHidden(true); }

  // Image assertions leave overlays out, including ones added meanwhile.
  // Afterwards overlays that the test had hidden itself remain hidden.
  async _withoutOverlays(callback) {
    this.#suspended++;
    try {
      if (this.#overlays.size) await this.#render();
      return await callback();
    } finally {
      this.#suspended--;
      // A page closed during the capture must not replace the original error.
      if (this.#overlays.size) await this.#render().catch(() => {});
    }
  }
}
