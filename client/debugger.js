import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ClientEventEmitter } from './event-emitter.js';
import { formatLocator } from './recorder/locators.js';
import { testIdAttribute } from './locators.js';

const kApiCallsFlushDelay = 500;
const internalStorage = new AsyncLocalStorage();
const activeCallStorage = new AsyncLocalStorage();

const sourceCache = new Map();

export function isInternalCall() {
  return internalStorage.getStore() === true;
}

export function runWithInternal(internal, fn) {
  return internalStorage.run(internal ? true : isInternalCall(), fn);
}

// Collapse newlines so call log entries stay on a single line (matches Playwright UI).
export function collapseNewlines(text) {
  return String(text ?? '').replace(/\r?\n/g, '\\n');
}

function readSourceText(file) {
  if (!file || typeof file !== 'string') return null;
  if (sourceCache.has(file)) return sourceCache.get(file);
  let text = null;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    text = null;
  }
  sourceCache.set(file, text);
  return text;
}

export function clearSourceCache() {
  sourceCache.clear();
}

const INTERNAL_FILE_RE = /(?:^|[/\\])(?:node:internal|node_modules[/\\]|tools[/\\]reference-(?:test|inspector)\.)/;
const CLIENT_INTERNAL_RE = /(?:^|[/\\])client[/\\](?!test[/\\])(?:(?:debugger|index|locators|events|expect|handles|input|bindings|capture|coverage|network|routes|har|storage|tracing|uploads|websockets|workers|api|browser-server|attachment|driver|logger|clock|credentials|screencast|video|webmcp|locator-handlers|selector-wait|frame-selectors|visible-selectors|event-emitter|errors)(?:-[\w-]+)?\.m?js$|recorder[/\\])/;

export function parseStackLocation(stack, skipPredicate) {
  if (typeof stack !== 'string') return undefined;
  const lines = stack.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith('at ')) continue;
    const match = /\(([^()]+):(\d+):(\d+)\)$/.exec(line) || /^at\s+(?:async\s+)?([^\s()]+):(\d+):(\d+)$/.exec(line);
    if (!match) continue;
    let file = match[1];
    if (file.startsWith('file://')) {
      try { file = fileURLToPath(file); } catch {}
    }
    if (INTERNAL_FILE_RE.test(file) || CLIENT_INTERNAL_RE.test(file)) continue;
    if (skipPredicate && skipPredicate(file)) continue;
    return {
      file,
      line: Number(match[2]),
      column: Number(match[3]),
    };
  }
  return undefined;
}

export function captureLocation() {
  // Matcher wrappers can occupy the entire default ten-frame stack.
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = Math.max(limit, 40);
    return parseStackLocation(new Error().stack);
  } finally { Error.stackTraceLimit = limit; }
}

export function matchesLocation(callLocation, target) {
  if (!callLocation?.file || !target?.file) return false;
  if (!callLocation.file.includes(target.file)) return false;
  if (target.line !== undefined && callLocation.line !== target.line) return false;
  if (target.column !== undefined && callLocation.column !== target.column) return false;
  return true;
}

function safeFormatLocator(selector) {
  if (typeof selector !== 'string') return '';
  try {
    return formatLocator('javascript', selector);
  } catch {
    return `locator(${JSON.stringify(selector)})`;
  }
}

function quoteShort(value) {
  return JSON.stringify(collapseNewlines(value));
}

export function formatCallTitle(method, args = []) {
  switch (method) {
    case 'pause': return 'Pause';
    case 'click': return `Click ${safeFormatLocator(args[0])}`;
    case 'dblclick': return `Double click ${safeFormatLocator(args[0])}`;
    case 'tap': return `Tap ${safeFormatLocator(args[0])}`;
    case 'fill': return `Fill ${quoteShort(args[1] ?? '')} ${safeFormatLocator(args[0])}`;
    case 'hover': return `Hover ${safeFormatLocator(args[0])}`;
    case 'focus': return `Focus ${safeFormatLocator(args[0])}`;
    case 'blur': return `Blur ${safeFormatLocator(args[0])}`;
    case 'check': return `Check ${safeFormatLocator(args[0])}`;
    case 'uncheck': return `Uncheck ${safeFormatLocator(args[0])}`;
    case 'setChecked': return `${args[1] ? 'Check' : 'Uncheck'} ${safeFormatLocator(args[0])}`;
    case 'press': return `Press "${collapseNewlines(args[1] ?? '')}" ${safeFormatLocator(args[0])}`;
    case 'type': return `Type "${collapseNewlines(args[1] ?? '')}" ${safeFormatLocator(args[0])}`;
    case 'selectOption': return `Select option ${safeFormatLocator(args[0])}`;
    case 'setInputFiles': return `Set input files ${safeFormatLocator(args[0])}`;
    case 'dispatchEvent': return `Dispatch "${collapseNewlines(args[1] ?? '')}" ${safeFormatLocator(args[0])}`;
    case 'selectText': return `Select text ${safeFormatLocator(args[0])}`;
    case 'scrollIntoViewIfNeeded': return `Scroll into view ${safeFormatLocator(args[0])}`;
    case 'isChecked': return `Is checked ${safeFormatLocator(args[0])}`;
    case 'isVisible': return `Is visible ${safeFormatLocator(args[0])}`;
    case 'isHidden': return `Is hidden ${safeFormatLocator(args[0])}`;
    case 'isEnabled': return `Is enabled ${safeFormatLocator(args[0])}`;
    case 'isDisabled': return `Is disabled ${safeFormatLocator(args[0])}`;
    case 'isEditable': return `Is editable ${safeFormatLocator(args[0])}`;
    case 'textContent': return `Get text content ${safeFormatLocator(args[0])}`;
    case 'innerText': return `Get inner text ${safeFormatLocator(args[0])}`;
    case 'innerHTML': return `Get inner HTML ${safeFormatLocator(args[0])}`;
    case 'inputValue': return `Get input value ${safeFormatLocator(args[0])}`;
    case 'getAttribute': return `Get attribute "${collapseNewlines(args[1] ?? '')}" ${safeFormatLocator(args[0])}`;
    case 'goto': return `Navigate to "${collapseNewlines(args[0] ?? '')}"`;
    case 'goBack': return 'Go back';
    case 'goForward': return 'Go forward';
    case 'reload': return 'Reload';
    case 'setContent': return 'Set content';
    case 'content': return 'Get content';
    case 'title': return 'Get title';
    case 'close': return 'Close page';
    case 'contextClose': return 'Close context';
    case 'waitForEvent': return `Wait for event "${collapseNewlines(args[0] ?? '')}"`;
    case 'waitForSelector': return `Wait for selector ${safeFormatLocator(args[0])}`;
    case 'waitForURL': return `Wait for navigation`;
    case 'waitForLoadState': return `Wait for load state "${collapseNewlines(args[0] ?? 'load')}"`;
    case 'waitForFunction': return 'Wait for function';
    case 'waitForRequest': return 'Wait for request';
    case 'waitForResponse': return 'Wait for response';
    case 'keyboard.type': return `Type "${collapseNewlines(args[0] ?? '')}"`;
    case 'keyboard.press': return `Press "${collapseNewlines(args[0] ?? '')}"`;
    case 'keyboard.down': return `Key down "${collapseNewlines(args[0] ?? '')}"`;
    case 'keyboard.up': return `Key up "${collapseNewlines(args[0] ?? '')}"`;
    case 'keyboard.insertText': return `Insert "${collapseNewlines(args[0] ?? '')}"`;
    case 'tracing.start': return 'Start tracing';
    case 'tracing.stop': return 'Stop tracing';
    case 'tracing.startChunk': return 'Start tracing chunk';
    case 'tracing.stopChunk': return 'Stop tracing chunk';
    case 'screenshot': return 'Screenshot';
    case 'pdf': return 'PDF';
    case 'evaluate': return 'Evaluate';
    case 'evaluateHandle': return 'Evaluate handle';
    default: return method;
  }
}

const AUTO_WAITING_METHODS = new Set([
  'click', 'dblclick', 'tap', 'fill', 'hover', 'focus', 'blur',
  'check', 'uncheck', 'setChecked', 'press', 'type', 'selectOption',
  'setInputFiles', 'dispatchEvent', 'selectText', 'scrollIntoViewIfNeeded',
  'isChecked', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable',
  'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute',
]);

const ACTION_POINT_METHODS = new Set([
  'click', 'dblclick', 'tap', 'hover', 'check', 'uncheck', 'setChecked',
]);

const NON_PAUSABLE_METHODS = new Set([
  'waitForEvent', 'waitForRequest', 'waitForResponse',
]);

const noopCtrl = {
  log() {},
  setActionPoint() {},
  async pauseBeforeInput() {},
  wasPaused() { return false; },
  pauseDuration() { return 0; },
  isPaused() { return false; },
};

export class Debugger extends ClientEventEmitter {
  #context;
  #pauseAt = {};
  #pausedCall = null;
  #pausedDetails = null;
  #enabled = false;
  #pauseBeforeWaitingActions = false;
  #apiCallsEnabled = false;
  #ongoingCalls = new Map();
  #history = [];
  #maxHistory = 200;
  #apiCallsWithPendingUpdates = new Set();
  #apiCallsFlushTimer = undefined;
  #muted = false;
  #nextId = 1;
  #listeners = new Set();
  #uiActive = false;

  constructor(context) {
    super();
    this.setMaxListeners(0);
    this.#context = context;
  }

  pausedDetails() {
    return this.#pausedDetails;
  }

  isPaused() {
    return this.#pausedCall !== null;
  }

  isEnabled() {
    return this.#enabled || this.#apiCallsEnabled || this.#uiActive;
  }

  _hasPausedArming() {
    return !!(this.#pauseAt.next || this.#pauseAt.location);
  }

  _isUiActive() {
    return this.#uiActive;
  }

  _setUiActive(active) {
    this.#uiActive = !!active;
    if (active) this.#enabled = true;
  }

  _addInspectorListener(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  _notifyInspector(event) {
    for (const listener of this.#listeners) {
      try { listener(event); } catch {}
    }
  }

  _snapshotState() {
    const paused = this.#pausedCall?.call ?? null;
    const files = new Map();
    const calls = this.#history.map(call => {
      if (call.location?.file && !files.has(call.location.file)) {
        const text = readSourceText(call.location.file);
        if (text !== null) files.set(call.location.file, text);
      }
      return {
        id: call.id,
        title: call.title,
        method: call.method,
        location: call.location,
        status: call.status,
        error: call.error,
        duration: call.endTime !== undefined ? Math.max(0, Math.round(call.endTime - call.startTime - (call.pauseDuration || 0))) : undefined,
        logs: call.log.slice(),
        actionPoint: call.actionPoint,
        selector: call.selector,
        paused: paused === call,
      };
    });
    return {
      paused: !!paused,
      pausedDetails: this.#pausedDetails,
      pausedLocation: paused?.location ?? null,
      actionPoint: paused?.actionPoint ?? null,
      highlightSelector: paused?.selector ?? null,
      testId: testIdAttribute(),
      calls,
      files: [...files.entries()].map(([file, text]) => ({ file, text })),
    };
  }

  async _enable() {
    if (this.#apiCallsEnabled) return;
    this.#apiCallsEnabled = true;
    this.#pauseBeforeWaitingActions = false;
    for (const id of this.#ongoingCalls.keys())
      this.#apiCallsWithPendingUpdates.add(id);
    this.#flushApiCalls();
  }

  async requestPause() {
    if (this.isPaused())
      throw new Error('Debugger is already paused');
    this.#setPauseBeforeWaitingActions();
    this.#setPauseAt({ next: true });
  }

  async resume() {
    if (!this.isPaused())
      throw new Error('Debugger is not paused');
    this.#resume();
  }

  async next() {
    if (!this.isPaused())
      throw new Error('Debugger is not paused');
    this.#setPauseBeforeWaitingActions();
    this.#setPauseAt({ next: true });
    this.#resume();
  }

  async runTo(location) {
    if (!this.isPaused())
      throw new Error('Debugger is not paused');
    if (!location || typeof location.file !== 'string')
      throw new TypeError('location.file must be a string');
    this.#setPauseBeforeWaitingActions();
    this.#setPauseAt({ location });
    this.#resume();
  }

  setMuted(muted) {
    this.#muted = !!muted;
  }

  _forceResume() {
    this.#pauseAt = {};
    this.#resume();
  }

  _dispose() {
    if (this.#apiCallsFlushTimer) {
      clearTimeout(this.#apiCallsFlushTimer);
      this.#apiCallsFlushTimer = undefined;
    }
    this.#pauseAt = {};
    this.#resume();
    this.#ongoingCalls.clear();
    this.#apiCallsWithPendingUpdates.clear();
  }

  _shouldResolveActionPoint() {
    return this.#apiCallsEnabled || this.#enabled || this.#uiActive;
  }

  _isTracking() {
    return this.#apiCallsEnabled || this.#enabled || this.#uiActive || this.#listeners.size > 0;
  }

  _isHistoryTracking() {
    return this.#uiActive || this.#listeners.size > 0;
  }

  _wrapApiCall(fn, options = {}) {
    if (typeof fn !== 'function') throw new TypeError('Expected function');
    return runWithInternal(options?.internal === true, fn);
  }

  async _runCall(meta, fn) {
    if (isInternalCall() || meta?.internal) return fn(noopCtrl);
    // Avoid nesting duplicate entries when one public wrapper delegates to another (e.g. dblclick -> click).
    if (!meta.allowNested && activeCallStorage.getStore()) return fn(noopCtrl);

    const id = 'call@' + this.#nextId++;
    const location = meta.location ?? captureLocation();
    const call = {
      id,
      title: meta.title ?? formatCallTitle(meta.method, meta.args),
      method: meta.method ?? '',
      selector: typeof meta.selector === 'string' ? meta.selector : undefined,
      location,
      log: [],
      sentLogCount: 0,
      actionPoint: undefined,
      status: 'running',
      error: undefined,
      startTime: performance.now(),
      endTime: undefined,
      pauseStartTime: undefined,
      pauseEndTime: undefined,
      pauseDuration: 0,
      isPauseCall: !!meta.isPauseCall,
      isAutoWaiting: !!meta.isAutoWaiting,
      isPausable: meta.isPausable !== false,
    };

    this.#ongoingCalls.set(id, call);
    if (this.#uiActive || this.#listeners.size > 0) {
      this.#pushHistory(call);
    }
    if (this.#apiCallsEnabled) {
      this.#apiCallsWithPendingUpdates.add(id);
      this.#flushApiCalls();
    } else if (this.#listeners.size > 0) {
      this._notifyInspector({ type: 'calls' });
    }

    const ctrl = {
      log: message => {
        if (!message) return;
        call.log.push(collapseNewlines(message));
        if (this.#apiCallsEnabled && this.#ongoingCalls.has(id)) {
          this.#apiCallsWithPendingUpdates.add(id);
          this.#scheduleApiCallsFlush();
        }
        if (this.#listeners.size > 0) this._notifyInspector({ type: 'calls' });
      },
      setActionPoint: point => {
        if (!point) return;
        call.actionPoint = { x: point.x, y: point.y };
        if (this.#apiCallsEnabled && this.#ongoingCalls.has(id)) {
          this.#apiCallsWithPendingUpdates.add(id);
          this.#flushApiCalls();
        }
        if (this.#listeners.size > 0) this._notifyInspector({ type: 'calls' });
      },
      pauseBeforeInput: async point => {
        if (point) {
          call.actionPoint = { x: point.x, y: point.y };
          if (this.#apiCallsEnabled && this.#ongoingCalls.has(id)) {
            this.#apiCallsWithPendingUpdates.add(id);
            this.#flushApiCalls();
          }
        }
        if (this.#muted) return;
        const pauseBeforeInput = !!this.#pauseAt.next && call.isPausable && call.isAutoWaiting && !this.#pauseBeforeWaitingActions;
        if (pauseBeforeInput) await this.#pause(call);
      },
      wasPaused: () => call.pauseStartTime !== undefined,
      pauseDuration: () => call.pauseDuration || 0,
      isPaused: () => this.#pausedCall?.call === call,
    };

    try {
      const pauseOnPauseCall = this.#enabled && call.isPauseCall;
      const pauseBeforeAction = !!this.#pauseAt.next && call.isPausable && (this.#pauseBeforeWaitingActions || !call.isAutoWaiting);
      const pauseOnLocation = !!this.#pauseAt.location && call.isPausable && matchesLocation(call.location, this.#pauseAt.location);
      if (!this.#muted && (pauseOnPauseCall || pauseBeforeAction || pauseOnLocation)) {
        if (this.#uiActive && meta.resolveActionPoint) {
          const point = await meta.resolveActionPoint();
          if (point) call.actionPoint = { x: point.x, y: point.y };
        }
        await this.#pause(call);
      }
      const result = await activeCallStorage.run(true, () => fn(ctrl));
      call.status = 'success';
      call.endTime = performance.now();
      return result;
    } catch (error) {
      call.status = 'error';
      call.error = error?.message || String(error);
      call.endTime = performance.now();
      throw error;
    } finally {
      if (this.#apiCallsEnabled) {
        this.#apiCallsWithPendingUpdates.add(id);
        this.#flushApiCalls();
      }
      this.#ongoingCalls.delete(id);
      if (this.#listeners.size > 0) this._notifyInspector({ type: 'calls' });
    }
  }

  _recordExternalCall(meta) {
    if (isInternalCall() || meta?.internal) return null;
    if (!this._isTracking()) return null;
    const id = 'call@' + this.#nextId++;
    const location = meta.location ?? captureLocation();
    const call = {
      id,
      title: meta.title ?? '',
      method: meta.method ?? '',
      location,
      log: Array.isArray(meta.log) ? meta.log.map(collapseNewlines) : [],
      sentLogCount: 0,
      actionPoint: meta.actionPoint,
      status: meta.status ?? 'running',
      error: meta.error,
      startTime: performance.now(),
      endTime: meta.status && meta.status !== 'running' ? performance.now() : undefined,
      pauseDuration: 0,
    };
    this.#ongoingCalls.set(id, call);
    if (this.#uiActive || this.#listeners.size > 0) this.#pushHistory(call);
    if (this.#apiCallsEnabled) {
      this.#apiCallsWithPendingUpdates.add(id);
      this.#flushApiCalls();
    } else if (this.#listeners.size > 0) {
      this._notifyInspector({ type: 'calls' });
    }
    const finish = (status, error, extraLogs) => {
      if (Array.isArray(extraLogs)) {
        for (const msg of extraLogs) call.log.push(collapseNewlines(msg));
      }
      call.status = status;
      call.error = error;
      call.endTime = performance.now();
      if (this.#apiCallsEnabled) {
        this.#apiCallsWithPendingUpdates.add(id);
        this.#flushApiCalls();
      }
      this.#ongoingCalls.delete(id);
      if (this.#listeners.size > 0) this._notifyInspector({ type: 'calls' });
    };
    return { call, finish };
  }

  _ensureHistoryRecorded() {
    for (const call of this.#ongoingCalls.values()) {
      if (!this.#history.includes(call)) this.#pushHistory(call);
    }
  }

  _clearHistory() {
    this.#history = [];
    if (this.#listeners.size > 0) this._notifyInspector({ type: 'calls' });
  }

  #pushHistory(call) {
    this.#history.push(call);
    if (this.#history.length > this.#maxHistory)
      this.#history.splice(0, this.#history.length - this.#maxHistory);
  }

  #setPauseBeforeWaitingActions() {
    if (this.#apiCallsEnabled) return;
    this.#pauseBeforeWaitingActions = true;
  }

  #setPauseAt(at = {}) {
    this.#enabled = true;
    this.#pauseAt = at;
  }

  #pause(call) {
    if (this.#muted || this.#pausedCall) return Promise.resolve();
    this.#pauseAt = {};
    call.pauseStartTime = performance.now();
    const details = {
      title: call.title,
      ...(call.location && { location: call.location }),
    };
    this.#pausedDetails = details;
    const promise = new Promise(resolve => {
      this.#pausedCall = { call, resolve };
    });
    this._notifyInspector({ type: 'paused', call });
    // Defer emission past the synchronous call frame so callers that invoke
    // `const p = page.click(...); await new Promise(r => dbg.once('pausedstatechanged', r));`
    // always observe the transition (matches upstream async channel delivery).
    queueMicrotask(() => this.emit('pausedstatechanged'));
    return promise;
  }

  #resume() {
    const paused = this.#pausedCall;
    if (!paused) return;
    const now = performance.now();
    paused.call.pauseEndTime = now;
    if (paused.call.pauseStartTime !== undefined) {
      paused.call.pauseDuration = (paused.call.pauseDuration || 0) + (now - paused.call.pauseStartTime);
    }
    this.#pausedCall = null;
    this.#pausedDetails = null;
    paused.resolve();
    this._notifyInspector({ type: 'resumed', call: paused.call });
    queueMicrotask(() => this.emit('pausedstatechanged'));
  }

  #scheduleApiCallsFlush() {
    if (this.#apiCallsFlushTimer || !this.#apiCallsWithPendingUpdates.size) return;
    this.#apiCallsFlushTimer = setTimeout(() => this.#flushApiCalls(), kApiCallsFlushDelay);
  }

  #flushApiCalls() {
    if (this.#apiCallsFlushTimer) {
      clearTimeout(this.#apiCallsFlushTimer);
      this.#apiCallsFlushTimer = undefined;
    }
    const updates = [];
    for (const id of this.#apiCallsWithPendingUpdates) {
      const call = this.#ongoingCalls.get(id);
      if (!call) continue;
      const update = {
        id: call.id,
        title: call.title,
        location: call.location,
        newLogEntries: call.log.slice(call.sentLogCount),
        actionPoint: call.actionPoint,
        status: call.error ? 'error' : call.status,
        error: call.error,
      };
      call.sentLogCount = call.log.length;
      updates.push(update);
    }
    this.#apiCallsWithPendingUpdates.clear();
    if (updates.length)
      this.emit('apicallsupdated', updates);
  }
}

export function createDebugger(context) {
  const dbg = new Debugger(context);
  context.debugger = dbg;
  return dbg;
}

export function installDebugger(context) {
  const dbg = createDebugger(context);

  // Wrap context.close so stepping can pause on page.context().close() (IN-024).
  const origClose = context.close.bind(context);
  context.close = function(options) {
    if (!dbg._isTracking() || isInternalCall()) return origClose(options);
    return dbg._runCall({
      method: 'contextClose',
      title: 'Close context',
      isPausable: true,
      isAutoWaiting: false,
    }, () => origClose(options));
  };

  // Wrap context.tracing methods so IN-016 shows Start/Stop tracing without touching client/tracing.js.
  if (context.tracing) {
    for (const name of ['start', 'stop', 'startChunk', 'stopChunk']) {
      if (typeof context.tracing[name] !== 'function') continue;
      const orig = context.tracing[name].bind(context.tracing);
      context.tracing[name] = function(...args) {
        if (!dbg._isTracking() || isInternalCall()) return orig(...args);
        const method = 'tracing.' + name;
        return dbg._runCall({
          method,
          title: formatCallTitle(method, args),
          isPausable: true,
          isAutoWaiting: false,
        }, () => orig(...args));
      };
    }
  }

  return dbg;
}

const PAGE_METHODS = [
  'click', 'dblclick', 'tap', 'fill', 'hover', 'focus', 'blur',
  'check', 'uncheck', 'setChecked', 'press', 'type', 'selectOption',
  'setInputFiles', 'dispatchEvent', 'selectText', 'scrollIntoViewIfNeeded',
  'isChecked', 'isVisible', 'isHidden', 'isEnabled', 'isDisabled', 'isEditable',
  'textContent', 'innerText', 'innerHTML', 'inputValue', 'getAttribute',
  'goto', 'goBack', 'goForward', 'reload', 'setContent', 'content', 'title',
  'close', 'waitForEvent', 'waitForSelector', 'waitForURL', 'waitForLoadState',
  'waitForFunction', 'waitForRequest', 'waitForResponse',
  'screenshot', 'pdf',
];

async function resolveActionPoint(page, selector, options, origBoundingBox) {
  if (typeof selector !== 'string' || !origBoundingBox) return undefined;
  try {
    const box = await runWithInternal(true, () => origBoundingBox.call(page, selector));
    if (!box || typeof box.x !== 'number' || typeof box.y !== 'number') return undefined;
    if (options?.position && typeof options.position.x === 'number' && typeof options.position.y === 'number') {
      return { x: box.x + options.position.x, y: box.y + options.position.y };
    }
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  } catch {
    return undefined;
  }
}

export function installDebuggerPage(page) {
  const dbg = page._context?.debugger;
  if (!dbg) return;

  const origBoundingBox = typeof page.boundingBox === 'function' ? page.boundingBox.bind(page) : null;

  for (const name of PAGE_METHODS) {
    const orig = page[name];
    if (typeof orig !== 'function') continue;
    const isAutoWaiting = AUTO_WAITING_METHODS.has(name);
    const hasActionPoint = ACTION_POINT_METHODS.has(name);
    const isPausable = !NON_PAUSABLE_METHODS.has(name);
    Object.defineProperty(page, name, {
      configurable: true,
      writable: true,
      value: function(...args) {
        if (!dbg._isTracking() || isInternalCall() || activeCallStorage.getStore()) {
          return orig.apply(this, args);
        }
        return dbg._runCall({
          method: name,
          args,
          selector: (isAutoWaiting && typeof args[0] === 'string') ? args[0] : undefined,
          title: formatCallTitle(name, args),
          isPausable,
          isAutoWaiting,
          resolveActionPoint: hasActionPoint && typeof args[0] === 'string'
            ? () => resolveActionPoint(this, args[0], args[1], origBoundingBox)
            : undefined,
        }, async ctrl => {
          const selector = args[0];
          const options = args[1];
          if (isAutoWaiting && typeof selector === 'string') {
            ctrl.log('waiting for ' + safeFormatLocator(selector));
          } else if (name === 'waitForEvent' && typeof selector === 'string') {
            ctrl.log('waiting for event "' + collapseNewlines(selector) + '"');
          }
          if (hasActionPoint && typeof selector === 'string' && dbg._shouldResolveActionPoint()) {
            const point = await resolveActionPoint(this, selector, options, origBoundingBox);
            if (point) {
              ctrl.log(`attempting ${name} action`);
              await ctrl.pauseBeforeInput(point);
            } else if (dbg._isTracking()) {
              await ctrl.pauseBeforeInput(undefined);
            }
          }
          // Preserve explicit timeout across pause (IN-011): orig starts its own clock after pause returns.
          return await orig.apply(this, args);
        });
      },
    });
  }

  // Wrap page.keyboard methods for IN-003 (Type "Hello\nworld") and IN-027 (step over press).
  if (page.keyboard) {
    for (const kname of ['type', 'press', 'down', 'up', 'insertText']) {
      const orig = page.keyboard[kname];
      if (typeof orig !== 'function') continue;
      page.keyboard[kname] = function(...args) {
        if (!dbg._isTracking() || isInternalCall() || activeCallStorage.getStore()) {
          return orig.apply(this, args);
        }
        const method = 'keyboard.' + kname;
        return dbg._runCall({
          method,
          args,
          title: formatCallTitle(method, args),
          isPausable: true,
          isAutoWaiting: false,
        }, () => orig.apply(this, args));
      };
    }
  }

  // Track expect(locator).* calls routed through page._assert() without touching client/expect.js.
  const origAssert = page._assert;
  if (typeof origAssert === 'function') {
    let lastAssert = null;
    page._assert = function(options, selector = ':root') {
      if (!dbg._isHistoryTracking() || isInternalCall() || activeCallStorage.getStore()) {
        return origAssert.call(this, options, selector);
      }
      const expr = String(options?.expression || '');
      const matcher = expr.replace(/\.([a-z])/g, (_, c) => c.toUpperCase());
      const title = `Expect "${options?.isNot ? 'not ' : ''}${matcher}" ${safeFormatLocator(selector)}`;
      const loc = captureLocation();
      const key = `${title}|${loc?.file || ''}:${loc?.line || ''}|${options?.totalTimeout ?? ''}`;
      const isRetry = lastAssert && lastAssert.key === key && (performance.now() - lastAssert.time) < 2000;
      let tracker;
      if (isRetry) {
        tracker = lastAssert.tracker;
        lastAssert.time = performance.now();
      } else {
        const timeout = options?.totalTimeout;
        const logs = [];
        if (timeout !== undefined) logs.push(`${title} with timeout ${timeout}ms`);
        logs.push('waiting for ' + safeFormatLocator(selector));
        tracker = dbg._recordExternalCall({
          method: 'expect',
          title,
          location: loc,
          log: logs,
          status: 'running',
        });
        lastAssert = tracker ? { key, tracker, time: performance.now() } : null;
      }
      return origAssert.call(this, options, selector).then(
        res => {
          if (tracker) {
            tracker.finish('success');
            if (lastAssert?.tracker === tracker) lastAssert = null;
          }
          return res;
        },
        err => {
          const msg = String(err?.message || '');
          const isRetrying = msg.includes('__blood_expect_retry__');
          if (!isRetrying && tracker) {
            tracker.finish('error', 'Expect failed');
            if (lastAssert?.tracker === tracker) lastAssert = null;
          }
          throw err;
        },
      );
    };
  }
}
