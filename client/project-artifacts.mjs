// Captures are opt-in. Hold temporary files until after fixture and worker
// cleanup so a teardown error also counts as an unexpected result.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { crc32, inflateRawSync } from 'node:zlib';

const recordingModes = ['off','on','on-first-retry','on-all-retries','retain-on-failure',
  'retain-on-first-failure','retain-on-failure-and-retries'];
const screenshotModes = ['off','on','only-on-failure','on-first-failure'];
const ZIP_LFH_SIG = 0x04034b50;
const ZIP_CDH_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;
const UTF8_FLAG = 0x0800;

function normalize(value, modes, name) {
  const options = typeof value === 'string' ? {mode:value} : value ?? {mode:'off'};
  if (!modes.includes(options.mode)) throw Error('Unsupported ' + name + ' mode: ' + options.mode);
  return options;
}

// Traces and videos share their modes.
const records = (mode, retry) => mode === 'on' || mode === 'retain-on-failure' || mode === 'retain-on-failure-and-retries' ||
  (mode === 'retain-on-first-failure' && retry === 0) || (mode === 'on-first-retry' && retry === 1) ||
  (mode === 'on-all-retries' && retry > 0);
const retains = (mode, retry) => !mode.startsWith('retain-') || (mode === 'retain-on-failure-and-retries' && retry > 0);

function videoOptions(value) {
  const {mode, size, fps, show, ...unknown} = normalize(value === 'retry-with-video' ? 'on-first-retry' : value, recordingModes, 'video');
  const [name] = Object.keys(unknown);
  if (name) throw Error('Unsupported video option: ' + name);
  if (show !== undefined && (!show || typeof show !== 'object')) throw TypeError('video.show must be an object');
  const {test, actions, ...others} = show ?? {};
  const [other] = Object.keys(others);
  if (other) throw Error('Unsupported video.show option: ' + other);
  if (test?.level !== undefined && !['file', 'title', 'step'].includes(test.level))
    throw Error('video.show.test.level: expected one of (file|title|step)');
  return {mode, size, fps, show:{test, actions}};
}

const places = {'top-left':'top:6px;left:6px', top:'top:6px;left:50%;transform:translateX(-50%)', 'top-right':'top:6px;right:6px',
  'bottom-left':'bottom:6px;left:6px', bottom:'bottom:6px;left:50%;transform:translateX(-50%)', 'bottom-right':'bottom:6px;right:6px'};

// Shows the file, the test and its current steps in the recorded page, with one
// overlay per page. Layout and levels follow Playwright 1.66.1 (Apache-2.0).
async function showTestTitle(context, info, {level = 'step', position = 'top-left', fontSize = 14}) {
  const title = level === 'file' ? [info.titlePath[0]] : info.titlePath, steps = [];
  const overlays = new Map();
  const escape = text => String(text).replace(/[&<>"]/g, c => '&#' + c.charCodeAt(0) + ';');
  const draw = async () => {
    const lines = level === 'step' ? [...title, ...steps] : title;
    const html = '<div style="white-space:nowrap;font-size:' + Number(fontSize) + 'px;padding:3px 6px;background:rgba(0,0,0,.5);color:white;' +
      'border-radius:4px;position:absolute;' + (places[position] ?? places['top-left']) + '">' +
      lines.map(line => '<div>' + escape(line) + '</div>').join('') + '</div>';
    for (const page of context.pages()) {
      await overlays.get(page)?.dispose();
      overlays.delete(page);
      overlays.set(page, await page.screencast.showOverlay(html));
    }
  };
  // Drawing twice at once could leave an overlay behind.
  let last = Promise.resolve();
  const update = () => last = last.then(draw).catch(() => {});
  info._stepObserver = {
    begin: title => { steps.push(title); return update(); },
    end: () => { steps.pop(); return update(); },
  };
  context.on('page', () => { void update(); });
  await update();
}

function sourceExtension(file) {
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.jsx', '.mjs', '.cjs']) {
    if (file.endsWith(ext)) return ext;
  }
  return '.js';
}

function sha1Hex(data) {
  return createHash('sha1').update(data).digest('hex');
}

function safeReadFile(path) {
  try { return readFileSync(path); }
  catch { return undefined; }
}

function checkZipName(name) {
  if (!name || name.includes('\0') || name.includes('\\') || /^[a-zA-Z]:|^\//.test(name) || name.split('/').includes('..'))
    throw Error('Invalid ZIP entry name: ' + name);
}

function readZipEntriesSync(data) {
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (data.readUInt32LE(i) === ZIP_EOCD_SIG && i + 22 + data.readUInt16LE(i + 20) === data.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw Error('Invalid ZIP archive: EOCD not found');
  const count = data.readUInt16LE(eocd + 10);
  const offset = data.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) throw Error('ZIP64 archives are not supported');
  const entries = [];
  let at = offset;
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd || data.readUInt32LE(at) !== ZIP_CDH_SIG)
      throw Error('Invalid ZIP archive: bad central directory');
    const nameLen = data.readUInt16LE(at + 28);
    const extraLen = data.readUInt16LE(at + 30);
    const commentLen = data.readUInt16LE(at + 32);
    const next = at + 46 + nameLen + extraLen + commentLen;
    if (next > eocd) throw Error('Invalid ZIP archive: truncated central directory');
    const name = data.toString('utf8', at + 46, at + 46 + nameLen);
    checkZipName(name);
    const flags = data.readUInt16LE(at + 8);
    const method = data.readUInt16LE(at + 10);
    const expectedCrc = data.readUInt32LE(at + 16);
    const packedSize = data.readUInt32LE(at + 20);
    const size = data.readUInt32LE(at + 24);
    const localOffset = data.readUInt32LE(at + 42);
    if (flags & 1) throw Error('Encrypted ZIP entry not supported: ' + name);
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== ZIP_LFH_SIG)
      throw Error('Invalid ZIP local header: ' + name);
    const dataStart = localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    if (dataStart + packedSize > data.length) throw Error('Truncated ZIP entry: ' + name);
    const packed = data.subarray(dataStart, dataStart + packedSize);
    let body;
    if (method === 0) body = Buffer.from(packed);
    else if (method === 8) body = inflateRawSync(packed, {maxOutputLength:Math.max(1, size)});
    else throw Error('Unsupported ZIP compression method ' + method + ': ' + name);
    if (body.length !== size || crc32(body) !== expectedCrc)
      throw Error('Corrupt ZIP entry: ' + name);
    entries.push({name, body});
    at = next;
  }
  return entries;
}

function buildZipSync(entries) {
  if (entries.length >= 0xffff) throw RangeError('ZIP archive has too many entries');
  const chunks = [];
  const directory = [];
  let offset = 0;
  for (const {name, body} of entries) {
    checkZipName(name);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const checksum = crc32(data);
    if (Math.max(data.length, offset + data.length) >= 0xffffffff)
      throw RangeError('ZIP archive exceeds 4 GiB');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(ZIP_LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(UTF8_FLAG, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(0x21, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(data.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(ZIP_CDH_SIG, 0);
    cdh.writeUInt16LE(20, 4);
    lfh.copy(cdh, 6, 4, 30);
    cdh.writeUInt32LE(offset, 42);
    chunks.push(lfh, nameBuf, data);
    directory.push(cdh, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(directory);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  chunks.push(cd, eocd);
  return Buffer.concat(chunks);
}

function formatErrorMessage(error) {
  if (error instanceof Error) {
    const name = error.name || 'Error';
    const message = error.message ?? '';
    return message.startsWith(name + ':') ? message : name + ': ' + message;
  }
  if (typeof error === 'string') return inspect(error);
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string') return error.message;
    if (typeof error.value === 'string') return error.value;
  }
  return String(error);
}

function stepMethod(category) {
  if (category === 'fixture') return 'fixture';
  if (category === 'hook') return 'hook';
  if (category === 'expect') return 'expect';
  if (category === 'test.attach') return 'attach';
  return 'step';
}

function preview(value, visited = new Set()) {
  if (visited.has(value)) return '';
  if (typeof value === 'object' && value) visited.add(value);
  if (Array.isArray(value)) return '[' + value.map(item => preview(item, visited)).join(', ') + ']';
  return value && typeof value === 'object' ? 'Object' : String(value);
}

// The viewer puts all traces of an archive on one time axis. Browser traces
// use a monotonic clock, steps have wall times.
function traceClockOffset(entries) {
  for (const {name, body} of entries) {
    if (!name.endsWith('.trace')) continue;
    try {
      const {wallTime, monotonicTime} = JSON.parse(body.toString('utf8', 0, body.indexOf(10)));
      if (Number.isFinite(monotonicTime - wallTime)) return monotonicTime - wallTime;
    } catch {}
  }
  return 0;
}

function buildTestRunnerTrace(info, result, effective, existingNames, clockOffset) {
  const includeAttachments = effective.attachments !== false;
  const includeSources = effective.sources !== false;
  const wallTime = info._startedAt ?? Date.now();
  const annotations = Array.isArray(info.annotations) && info.annotations.length
    ? info.annotations.map(({type, description}) => description === undefined ? {type} : {type, description})
    : undefined;
  const lines = [JSON.stringify({
    version: 10,
    type: 'context-options',
    origin: 'testRunner',
    browserName: '',
    platform: process.platform,
    wallTime,
    monotonicTime: wallTime + clockOffset,
    title: info.title,
    options: {},
    sdkLanguage: 'javascript',
    ...(info.timeout !== undefined ? {testTimeout: info.timeout} : {}),
    ...(annotations ? {annotations} : {}),
  })];
  const extras = new Map();
  const referencedAttachments = new Set();
  let seq = 0;

  const resolveAttachment = att => {
    if (!includeAttachments || !att) return undefined;
    const body = att.body !== undefined ? Buffer.from(att.body) : (att.path ? safeReadFile(att.path) : undefined);
    if (body === undefined) return undefined;
    const file = 'attachments/' + sha1Hex(body);
    if (!existingNames.has(file) && !extras.has(file)) extras.set(file, body);
    return {name: att.name, contentType: att.contentType, file};
  };

  const visit = (step, parentId) => {
    // Library traces refer to the same identifier.
    const callId = step.stepId ?? 'step@' + (++seq);
    const startTime = clockOffset + (step.startTime instanceof Date ? step.startTime.getTime()
      : (typeof step.startTime === 'number' ? step.startTime : wallTime));
    const endTime = typeof step.duration === 'number' ? startTime + Math.max(0, step.duration) : startTime;
    const method = stepMethod(step.category);
    const stack = Array.isArray(step.stack) && step.stack.length
      ? step.stack
      : (step.location?.file ? [{file: step.location.file, line: step.location.line ?? 0, column: step.location.column ?? 0}] : undefined);
    lines.push(JSON.stringify({
      type: 'before',
      callId,
      ...(parentId ? {parentId} : {}),
      startTime,
      class: 'Test',
      method,
      title: step.title ?? method,
      ...(step.subtitle !== undefined ? {subtitle: step.subtitle} : {}),
      ...(step.params && typeof step.params === 'object' ? {params:
        Object.fromEntries(Object.entries(step.params).map(([name, value]) => [name, preview(value)]))} : {}),
      ...(stack ? {stack} : {}),
    }));
    for (const child of step.steps ?? []) visit(child, callId);
    let attachments;
    if (Array.isArray(step.attachmentIndices) && step.attachmentIndices.length) {
      const list = [];
      for (const index of step.attachmentIndices) {
        referencedAttachments.add(index);
        const resolved = resolveAttachment(info.attachments?.[index]);
        if (resolved) list.push(resolved);
      }
      if (list.length) attachments = list;
    }
    lines.push(JSON.stringify({
      type: 'after',
      callId,
      endTime,
      ...(step.error ? {error: {message: formatErrorMessage(step.error)}} : {}),
      ...(attachments ? {attachments} : {}),
    }));
  };

  for (const step of info._steps ?? []) visit(step, undefined);

  // Also emit Attach steps for attachments pushed directly (e.g. test.info().attachments.push
  // or captured screenshots) when not already linked to a step.
  const allAttachments = info.attachments ?? [];
  for (let i = 0; i < allAttachments.length; i++) {
    if (referencedAttachments.has(i)) continue;
    const att = allAttachments[i];
    if (!att || att.name === 'trace') continue;
    const callId = 'step@' + (++seq);
    const title = 'Attach "' + att.name + '"';
    lines.push(JSON.stringify({
      type: 'before',
      callId,
      startTime: wallTime + clockOffset,
      class: 'Test',
      method: 'attach',
      title,
    }));
    const resolved = resolveAttachment(att);
    lines.push(JSON.stringify({
      type: 'after',
      callId,
      endTime: wallTime + clockOffset,
      ...(resolved ? {attachments: [resolved]} : {}),
    }));
  }

  const rawErrors = result?.errors?.length ? result.errors : (!result?.ok && info.errors?.length ? info.errors : []);
  const formattedErrors = [], sites = new Map();
  for (const error of rawErrors) {
    const message = formatErrorMessage(error);
    if (!message || formattedErrors.includes(message)) continue;
    // Native TypeScript frames use file URLs, transformed frames use paths.
    const stack = String(error?.stack ?? '');
    const site = info.file && [info.file, pathToFileURL(info.file).href]
      .map(file => stack.split(file + ':')[1]?.match(/^(\d+):(\d+)/)).find(Boolean);
    if (site) sites.set(message, [{file:info.file, line:Number(site[1]), column:Number(site[2])}]);
    // Skip unprefixed duplicate of an Error whose "<Name>: <message>" is already emitted.
    if (formattedErrors.some(prev => prev.endsWith(': ' + message))) continue;
    const prevIdx = formattedErrors.findIndex(prev => message.endsWith(': ' + prev));
    if (prevIdx >= 0) formattedErrors[prevIdx] = message;
    else formattedErrors.push(message);
  }
  for (const message of formattedErrors)
    lines.push(JSON.stringify({type: 'error', message, stack: sites.get(message)}));

  const hasSrc = [...existingNames].some(name => name.startsWith('src/'));
  if (includeSources && info.file && !hasSrc) {
    const content = safeReadFile(info.file);
    if (content !== undefined) {
      const name = 'src/' + sha1Hex(Buffer.from(info.file, 'utf8')) + sourceExtension(info.file);
      if (!extras.has(name)) extras.set(name, content);
    }
  }

  return {
    trace: Buffer.from(lines.join('\n') + '\n', 'utf8'),
    extras,
  };
}

// Every context of a test has its own recording. Only their event files share names.
function mergeTraces(paths) {
  const entries = new Map();
  for (const [index, path] of paths.entries()) for (const {name, body} of readZipEntriesSync(readFileSync(path))) {
    const unique = paths.length > 1 && /^trace\.[a-z]+$/.test(name) ? index + '-' + name : name;
    if (!entries.has(unique)) entries.set(unique, {name:unique, body});
  }
  return [...entries.values()];
}

function writeAugmentedZip(sourcePaths, destination, info, result, effective, requests = []) {
  try {
    const existing = mergeTraces(sourcePaths);
    // Resources are named after their content. A page may have loaded the same.
    const present = new Set(existing.map(entry => entry.name));
    existing.push(...requests.filter(entry => !present.has(entry.name)));
    const filtered = existing.filter(entry => entry.name !== 'test.trace');
    const names = new Set(filtered.map(entry => entry.name));
    const {trace, extras} = buildTestRunnerTrace(info, result, effective, names, traceClockOffset(filtered));
    const entries = [...filtered, {name: 'test.trace', body: trace}];
    for (const [name, body] of extras) entries.push({name, body});
    mkdirSync(dirname(destination), {recursive:true});
    writeFileSync(destination, buildZipSync(entries));
  } catch {
    if (!sourcePaths.length) return;
    // Keep every context when the combined archive exceeds the ZIP limits.
    mkdirSync(dirname(destination), {recursive:true});
    for (const [index, path] of sourcePaths.entries()) {
      const target = index ? info.outputPath('trace-' + (index + 1) + '.zip') : destination;
      copyFileSync(path, target);
      if (index) info.attachments.push({name:'trace', contentType:'application/zip', path:target});
    }
  }
}

export function validateCaptures(use) {
  normalize(use.trace, recordingModes, 'trace');
  videoOptions(use.video);
  normalize(use.screenshot, screenshotModes, 'screenshot');
}

function captureFolder(dir) {
  mkdirSync(dir, {recursive:true});
  return mkdtempSync(join(dir, 'capture-'));
}

// The caller can supply a folder which outlives the test, for its worker.
export function captures(info, dir, artifacts) {
  const pending = [];
  const collected = new Set(), requests = new Map(), requestFiles = new Map();
  let requestChunks = 0, firstTrace, recordsTrace = false;
  const screenshotters = [];
  const snapped = new WeakSet();
  let folder = artifacts, traces = 0, number = 0, videos = 0;
  const prefix = artifacts ? randomUUID() + '-' : '';
  let traceConfig;
  const stage = (name, contentType, file, retain) => {
    folder ??= captureFolder(dir);
    const path = join(folder, prefix + file);
    pending.push({name, contentType, file, path, retain});
    return path;
  };
  const stopRequests = context => {
    if (!requests.delete(context)) return;
    const files = context.tracing._stopTrace();
    const name = files.length && 'api-' + ++requestChunks;
    for (const file of files) requestFiles.set(file.name ?? name + file.suffix, file.body);
  };
  const settings = trace => {
    const normalized = normalize(trace, recordingModes, 'trace');
    traceConfig = normalized;
    return recordsTrace = records(normalized.mode, info.retry);
  };
  return {
    artifactsDir() { return folder ??= captureFolder(dir); },
    // Also decides for tests which never create a browser context.
    configure(trace) { settings(trace); },
    isTracing() { return recordsTrace; },
    traceRequests(context) {
      if (!recordsTrace || requests.has(context)) return;
      context.tracing._startTrace(info.title);
      requests.set(context, true);
    },
    finishRequests(context) { stopRequests(context); },
    finishAllRequests() { for (const context of [...requests.keys()]) stopRequests(context); },
    // Only the context fixture records. Its files are complete after the context has closed.
    video(value) {
      const {mode, show, ...options} = videoOptions(value);
      if (!records(mode, info.retry)) return;
      const pages = [];
      return {
        async showTitles(context) {
          if (show.actions) context.on('page', page => { page.screencast.showActions(show.actions).catch(() => {}); });
          if (show.test) await showTestTitle(context, info, show.test);
        },
        options:{...options, dir:folder ??= captureFolder(dir)},
        follow: context => context.on('page', page => pages.push(page)),
        async save() {
          for (const page of pages) {
            const file = 'video' + (videos ? '-' + videos : '') + '.webm';
            videos++;
            // A failed encoder has already issued a warning. It must not fail the test.
            await page.video().saveAs(join(folder, prefix + file)).then(
              () => stage('video', 'video/webm', file, retains(mode, info.retry)), () => {});
          }
        },
      };
    },
    async start(context, trace, screenshot) {
      const recording = settings(trace);
      const {mode, attachments: _attachments, ...options} = traceConfig;
      const {mode:shot, ...shotOptions} = normalize(screenshot, screenshotModes, 'screenshot');
      const retry = info.retry;
      const shouldSnap = shot === 'on' || shot === 'only-on-failure' || (shot === 'on-first-failure' && retry === 0);
      const snap = async () => {
        if (!shouldSnap || context.isClosed()) return;
        const failed = info.status !== 'skipped' && info.status !== info.expectedStatus;
        for (const page of context.pages()) {
          if (page.isClosed() || snapped.has(page)) continue;
          snapped.add(page);
          const path = stage('screenshot', 'image/png', 'test-' + (failed ? 'failed-' : 'finished-') + (++number) + '.png', shot === 'on');
          await page.screenshot({...shotOptions, path, type:'png'}).catch(() => {});
        }
      };
      if (shouldSnap) screenshotters.push(snap);
      if (recording) {
        const title = info.line && info.titlePath?.length > 1
          ? [info.titlePath[0] + ':' + info.line, ...info.titlePath.slice(1)].join(' › ') : info.title;
        await context.tracing.start({title, screenshots:true, snapshots:true, sources:true, ...options,
          ...(info._liveSnapshot && {live:true})});
        if (info._liveSnapshot) context._liveSnapshot = info._liveSnapshot;
        if (context.request?.tracing?._startTrace) this.traceRequests(context.request);
      }
      let stopped;
      const stop = () => {
        if (stopped) return stopped;
        stopped = (async () => {
          if (info._liveSnapshot) delete context._liveSnapshot;
          if (context?._stopTestCapture === stop) context._stopTestCapture = undefined;
          if (context.request) stopRequests(context.request);
          if (context.isClosed()) return;
          if (recording) {
            const file = ++traces === 1 ? 'trace.zip' : 'trace-' + traces + '.zip';
            const path = stage('trace', 'application/zip', file, retains(mode, retry));
            await context.tracing.stop({path});
          }
          await snap();
        })();
        return stopped;
      };
      if (context && typeof context === 'object' && !context._stopTestCapture)
        context._stopTestCapture = stop;
      return stop;
    },
    async snapshot() {
      for (const snap of screenshotters) await snap();
    },
    // Attach everything except the trace, whose steps are not complete yet.
    collect(result) {
      for (const {file, name, contentType, path, retain} of pending) {
        if (name === 'trace' || collected.has(path) || (!retain && result.ok)) continue;
        collected.add(path);
        const destination = info.outputPath(name === 'screenshot' && !result.ok ?
          file.replace('test-finished-', 'test-failed-') : file);
        copyFileSync(path, destination);
        info.attachments.push({name, contentType, path:destination});
      }
    },
    finish(result) {
      this.attachTrace(result);
      this.collect(result);
      this.writeTrace(result);
    },
    attachTrace(result) {
      const rawTrace = traceConfig ?? info.project?.use?.trace;
      const effective = rawTrace !== undefined ? normalize(rawTrace, recordingModes, 'trace') : undefined;
      let first;
      for (const {name, contentType, path, retain} of pending) {
        if (name !== 'trace' || (!retain && result.ok)) continue;
        if (first) { first.paths.push(path); continue; }
        first = {paths:[path], destination:info.outputPath('trace.zip'), effective};
        info.attachments.push({name, contentType, path:first.destination});
      }
      if (!first && effective &&
        info.status !== 'skipped' &&
        records(effective.mode, info.retry) &&
        (retains(effective.mode, info.retry) || !result.ok)) {
        first = {paths:[], destination:info.outputPath('trace.zip'), effective};
        info.attachments.push({name:'trace', contentType:'application/zip', path:first.destination});
      }
      firstTrace = first;
    },
    // The steps of a failed test include the cleanup of its worker. The caller
    // writes the first archive once those are known.
    writeTrace(result) {
      try {
        const first = firstTrace;
        firstTrace = undefined;
        if (first) writeAugmentedZip(first.paths, first.destination, info, result, first.effective,
          [...requestFiles].map(([name, body]) => ({name, body})));
      } finally {
        if (artifacts) for (const {path} of pending) rmSync(path, {force:true});
        else if (folder) rmSync(folder, {recursive:true, force:true});
      }
    },
  };
}
