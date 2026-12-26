import { Download } from './downloads.js';
import { EventEmitter } from 'node:events';
import { inspect } from 'node:util';
import { TimeoutError } from './errors.js';
import { matchesURL } from './network.js';
import { remoteValue } from './handles.js';
import { installWebSockets } from './websockets.js';

export function installEvents(target, change = () => {}, watchFailure) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  target._emit = events.emit.bind(events);
  target.listenerCount = events.listenerCount.bind(events);
  target.listeners = events.listeners.bind(events);
  target._eventNames = () => events.eventNames();
  // Listener removal can wait for work which was already dispatched.
  // Keep the original callback visible to listeners(), off() and listenerCount().
  const running = new Set();
  for (const method of ['on','once','addListener','prependListener','prependOnceListener']) {
    target[method] = (name, listener) => {
      if (typeof listener !== 'function') throw TypeError('Expected an event listener');
      function dispatch(...args) {
        if (method === 'once' || method === 'prependOnceListener') events.off(name, dispatch);
        const result = listener.apply(target, args);
        if (!result?.then) return;
        const entry = {name, promise:Promise.resolve(result), handled:false};
        running.add(entry);
        entry.promise.then(() => running.delete(entry), error => {
          running.delete(entry);
          if (!entry.handled) throw error;
        });
      }
      dispatch.listener = listener;
      events[method.startsWith('prepend') ? 'prependListener' : 'on'](name, dispatch);
      change(name);
      return target;
    };
  }
  target.removeListener = target.off = (name, listener) => {
    events.off(name, listener);
    change(name);
    return target;
  };
  target.removeAllListeners = async (name, {behavior = 'default'} = {}) => {
    if (!['default', 'wait', 'ignoreErrors'].includes(behavior)) throw TypeError('Invalid listener removal behavior');
    for (const key of name === undefined ? events.eventNames() : [name]) {
      events.removeAllListeners(key);
      change(key);
    }
    if (behavior === 'default') return;
    const pending = [];
    for (const entry of running) {
      if (name !== undefined && entry.name !== name) continue;
      entry.handled = true;
      pending.push(entry.promise);
    }
    if (behavior === 'wait') {
      const results = await Promise.allSettled(pending);
      const rejected = results.find(item => item.status === 'rejected');
      if (rejected) throw rejected.reason;
    }
  };
  function wait(name, opts, label, api) {
    if (typeof opts === 'function') opts = {predicate:opts};
    const timeout = opts.timeout ?? target._timeout ?? target._context?._timeout ?? 30000;
    const failure = new TimeoutError('Timeout ' + timeout + 'ms exceeded while waiting for ' + label);
    Error.captureStackTrace(failure, api);
    return new Promise((resolve, reject) => {
      let timer, unwatch, doneWaiting = false;
      function settle(done, value) {
        if (doneWaiting) return;
        doneWaiting = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', aborted);
        target.off(name, receive);
        events.off('close', closed);
        unwatch?.();
        done(value);
      }
      async function receive(value) {
        if (doneWaiting) return;
        try {
          const accepted = opts.predicate ? opts.predicate(value) : true;
          if (accepted?.then ? await accepted : accepted) settle(resolve, value);
        } catch (e) { settle(reject,e); }
      }
      function closed() { settle(reject, Error('Target page, context or browser has been closed')); }
      function aborted() { settle(reject, Object.assign(Error('Operation aborted',{cause:opts.signal.reason}),{name:'AbortError'})); }
      if (opts.signal?.aborted) return aborted();
      opts.signal?.addEventListener('abort', aborted, {once:true});
      if (timeout) timer = setTimeout(() => settle(reject, failure), timeout);
      if (watchFailure) {
        unwatch = watchFailure(name, message => settle(reject, Error(message)));
        if (doneWaiting) return;
      } else if (name !== 'close') events.on('close', closed);
      target.on(name, receive);
    });
  }
  target.waitForEvent = (name, opts = {}) => wait(name, opts, 'event "' + name + '"', target.waitForEvent);
  if (target._context) {
    for (const [method,name] of [['waitForRequest','request'],['waitForResponse','response']]) {
      target[method] = (pattern,opts = {}) => {
        const predicate = typeof pattern === 'function' ? pattern : item => matchesURL(pattern,item.url());
        const text = typeof pattern === 'string' ? JSON.stringify(pattern.length > 50 ? pattern.slice(0,49) + '…' : pattern) : String(pattern);
        return wait(name,{...opts,predicate},name + (typeof pattern === 'function' ? '' : ' ' + text),target[method]);
      };
    }
  }
}

class Dialog {
  #finished = false;
  constructor(page, event, reply) { this._page = page; this._event = event; this._reply = reply; }
  page() { return this._page; }
  message() { return this._event.message; }
  type() { return this._event.type; }
  defaultValue() { return this._event.initial; }
  async _handle(accept, promptText) {
    if (this.#finished) throw Error('Cannot handle dialog which is already handled!');
    this.#finished = true;
    clearTimeout(this._timer);
    this._reply({id:this._event.id,accept,promptText});
  }
  accept(promptText) { return this._handle(true, promptText); }
  dismiss() { return this._handle(false); }
  _close() { if (!this.#finished) return this.dismiss(); }
}

// Match Playwright's text for each engine's remote objects.
function previewRemote(obj, engine) {
  if (!obj.objectId) return String(remoteValue(obj));
  if (obj.subtype === 'node') return 'JSHandle@node';
  if (engine === 'firefox') {
    if (obj.type === 'symbol') return 'Symbol()';
    const names = {regexp:'RegExp',weakmap:'WeakMap',weakset:'WeakSet'};
    if (obj.subtype) return names[obj.subtype] || obj.subtype[0].toUpperCase() + obj.subtype.slice(1);
    return 'JSHandle@' + (obj.type || 'object');
  }
  const props = obj.preview?.properties;
  if (obj.description === 'Object' && props)
    return '{' + props.map(p => p.name + ': ' + p.value).join(', ') + '}';
  if (obj.subtype === 'array' && props) {
    const tokens = [];
    let index = 0;
    for (const p of props.filter(p => /^\d+$/.test(p.name)).sort((a,b) => a.name - b.name)) {
      const gap = p.name - index;
      if (gap > 0) tokens.push(gap === 1 ? 'empty' : 'empty x ' + gap);
      tokens.push(String(p.value));
      index = Number(p.name) + 1;
    }
    return '[' + tokens.join(', ') + ']';
  }
  return obj.description ?? 'JSHandle@' + (obj.subtype || obj.type);
}

// "Name: message", as reported by all three engines.
function pageError(text, stack, name) {
  const colon = text.indexOf(':');
  const error = Error(colon >= 0 && colon + 2 <= text.length ? text.slice(colon + 2) : text);
  error.stack = stack;
  error.name = name ?? (colon < 0 ? '' : text.slice(0,colon));
  return error;
}

function parsePageError(data) {
  const details = data.exceptionDetails;
  if (!details) {
    const frames = (data.stack || '').split('\n').filter(Boolean).map(line => line.replace(/([^@]*)@(.*)/, '    at $1 ($2)'));
    return pageError(data.message, [data.message,...frames].join('\n'));
  }
  const {exception} = details;
  let text = exception ? exception.description || String(exception.value) : details.text;
  // CDP call frames are zero-based, V8 stacks are one-based.
  if (!exception) for (const f of details.stackTrace?.callFrames || [])
    text += '\n    at ' + (f.functionName || '<anonymous>') + ' (' + f.url + ':' + (f.lineNumber + 1) + ':' + (f.columnNumber + 1) + ')';
  const lines = text.split('\n');
  const first = lines.findIndex(line => line.startsWith('    at'));
  const name = exception?.preview?.properties.find(p => p.name === 'name');
  return pageError(first < 0 ? text : lines.slice(0,first).join('\n'), first < 0 ? '' : text, name && (name.value ?? 'Error'));
}

class ConsoleMessage {
  #args;
  constructor(page, {type,args = [],text,location,time}) {
    this._page = page;
    this._type = type === 'warn' ? 'warning' : type;
    this._remote = args.map(remote => ({remote,preview:previewRemote(remote,page._driver.engine)}));
    this._text = args.length ? this._remote.map(a => a.preview).join(' ') : text || '';
    this._time = time ?? Date.now();
    const {url = '',lineNumber = 0,columnNumber = 0} = location || {};
    this._location = {url,line:lineNumber,column:columnNumber,lineNumber,columnNumber};
  }
  page() { return this._page; }
  type() { return this._type; }
  text() { return this._text; }
  args() { return this.#args ??= this._remote.map(a => this._page._remoteHandle(a.remote,a.preview)); }
  location() { return {...this._location}; }
  timestamp() { return this._time; }
  [inspect.custom]() { return this._text; }
}

const localEvents = new Set(['crash','disconnected']);
export function installPageEvents(page, request) {
  let chooser = false, pumping = false;
  const sockets = installWebSockets(page, installEvents);
  const watched = () => !page.isClosed() && !page._closing && (page._context._watchTargets || page._hasBindings() || sockets.active() || page._networkWaits || page._driver.routes.get(page._id)?.length ||
    [...page._eventNames(), ...page._context._eventNames()].some(k => !localEvents.has(k)));
  async function pump() {
    if (pumping || !watched()) return;
    pumping = true;
    try {
      while (watched()) {
        await request('events','','');
        if (watched()) await new Promise(resolve => setTimeout(resolve, 12));
      }
    } catch (err) {
      if (!page.isClosed() && !page._closing) page._eventFailure = err;
    } finally { pumping = false; }
  }
  page._listen = name => {
    if (name === 'filechooser') {
      const enable = page.listenerCount(name) > 0;
      if (enable !== chooser) {
        chooser = enable;
        page._setFileChooserIntercept(enable).catch(e => { page._eventFailure = e; });
      }
    }
    queueMicrotask(pump);
  };
  installEvents(page, page._listen);
  const broadcast = (name, value) => {
    page._context._emit(name, value);
    page._emit(name, value);
  };
  // Keep the last 200 entries and the newest one before the current document.
  function history() {
    const entries = [];
    let mark;
    return {
      add(entry) { if (entries.length === 200) entries.shift(); entries.push(entry); },
      navigated() { mark = entries.at(-1); },
      clear() { entries.length = 0; },
      async list({filter = 'since-navigation'} = {}) {
        // A round trip delivers everything that the browser has already reported.
        if (!page.isClosed()) await page.urlAsync().catch(() => {});
        return entries.slice(filter === 'all' ? 0 : entries.lastIndexOf(mark) + 1);
      },
    };
  }
  const messages = history(), errors = history();
  page.consoleMessages = messages.list;
  page.clearConsoleMessages = async () => messages.clear();
  page.pageErrors = errors.list;
  page.clearPageErrors = async () => errors.clear();
  function addMessage(entry) {
    const message = new ConsoleMessage(page,entry);
    messages.add(message);
    broadcast('console',message);
  }
  function addError(err) {
    errors.add(err);
    page._emit('pageerror',err);
    // Browser stacks are one-based. WebError uses zero-based coordinates.
    const match = err.stack?.match(/^\s*at (?:.*?\()?([^\n()]+):(\d+):(\d+)\)?$/m);
    const location = match ? {url:match[1], line:+match[2]-1, column:+match[3]-1} : {url:'', line:0, column:0};
    page._context._emit('weberror',{page:() => page,error:() => err,location:() => location});
  }
  let last;
  function repeat({count,timestamp}) {
    if (!last) return;
    for (; last.count < count; last.count++) addMessage({...last.entry,time:timestamp ? timestamp * 1000 : undefined});
  }
  // WebKit reports uncaught errors as console messages and merges repeated ones.
  function webkitMessage({type,level,text,parameters,url,line,column,source,stackTrace,timestamp}) {
    last = undefined;
    if (level === 'error' && source === 'javascript') {
      const frames = stackTrace?.callFrames.map(f => '    at ' + (f.functionName || 'unknown') + ' (' + f.url + ':' + f.lineNumber + ':' + f.columnNumber + ')');
      return addError(pageError(text, frames ? [text,...frames].join('\n') : ''));
    }
    last = {count:0,entry:{
      type:type === 'log' ? level : type === 'timing' ? 'timeEnd' : type || '',
      args:parameters,text,location:{url,lineNumber:(line || 1) - 1,columnNumber:(column || 1) - 1},
    }};
    repeat({count:1,timestamp});
  }
  page._beginClose = () => {
    page._closing = true;
    page._dialog?._close();
  };
  page._closed = () => {
    page._beginClose();
    sockets.close();
    page._context._forgetBindings(page);
    page._networkClosed();
    page._clearDocumentCallbacks();
    page._remotes.clear();
    page._emit('close', page);
    page._context._emit('pageclose', page);
  };
  page._signal = (signal, reply) => {
    if (signal.event === 'dialog') {
      // A script URL can show a dialog before a popup commits its first
      // document. The context can already answer it, but it has no page yet.
      const owner = page._opener && !page._generation ? null : page;
      const dialog = page._dialog = new Dialog(owner, signal, reply);
      const shouldWait = page.listenerCount('dialog') || page._context.listenerCount('dialog');
      dialog._timer = setTimeout(() => dialog._close(), 30000);
      try { broadcast('dialog',dialog); }
      catch (err) { dialog._close(); throw err; }
      if (!shouldWait) {
        if (dialog.type() === 'beforeunload') dialog.accept();
        else dialog.dismiss();
      }
      return;
    }
    if (signal.event === 'filechooser') {
      const chooser = page._createFileChooser(signal);
      if (signal.objectId && !signal.multiple) {
        request('upload.chooserMultiple','',JSON.stringify(signal)).then(
          value => { chooser._setMultiple(value === 'true'); page._emit('filechooser',chooser); },
          () => page._emit('filechooser',chooser)
        ).catch(err => { page._eventFailure = err; });
      } else page._emit('filechooser',chooser);
      return;
    }
    const {name,data} = signal;
    if (name === 'pageclosed') {
      if (!page._closing && page._context._pages.delete(page)) {
        page._driver.routes.delete(page._id);
        page._driver.pages.delete(page._id);
        page._closed();
        if (page._context._owned && !page._opener) page._context.close().catch(() => {});
      }
      return;
    }
    if (name === 'childnavigation') {
      const details = data.frame || data;
      const frame = page._networkFrames.get(details.id ?? details.frameId);
      if (frame) {
        frame._commits++;
        if (details.name) frame._name = details.name;
        frame._url = details.url + (details.urlFragment || '');
        page._emitFrame('framenavigated', frame);
      }
      return;
    }
    if (name === 'websocket') return sockets.signal(data);
    if (name.startsWith('request') || name.startsWith('response')) {
      if (page._driver.engine === 'firefox') sockets.network(signal);
      return page._networkSignal(signal);
    }
    if (name === 'framedetached' && data.frameId && page._driver.engine === 'firefox') sockets.close(data.frameId);
    if (name === 'download' || name === 'downloadstart') {
      const request = page._downloadStarted(data.url);
      if (request) page._downloadRequest = request;
      if (name === 'downloadstart') return;
      // A popup whose first navigation becomes an attachment has no committed
      // document. The initiating page receives its download.
      const owner = !page._generation && page._opener && !page._opener.isClosed() ? page._opener : page;
      const download = new Download(owner, data);
      owner._emit(name, download);
      page._context._emit(name, download);
      return;
    }
    if (name === 'frameattached' || name === 'framedetached') return page._frameSignal(name,data);
    if (name === 'dialogclosed') {
      const dialog = page._dialog;
      page._dialog = undefined;
      if (dialog) broadcast(name,dialog);
    } else if (name === 'binding') {
      page._bindingDispatch = page._takeBindingCalls(data);
    } else if (name === 'console') {
      if (data.message) webkitMessage(data.message);
      // Chromium replays messages of removed contexts when Runtime is enabled.
      else if (data.executionContextId !== 0)
        addMessage({type:data.type,args:data.args,location:data.location ?? data.stackTrace?.callFrames[0],time:data.timestamp});
    } else if (name === 'consolerepeat') {
      repeat(data);
    } else if (name === 'log') {
      const {level,text,source,url,lineNumber,timestamp} = data.entry;
      if (source !== 'worker') addMessage({type:level,text,location:{url,lineNumber},time:timestamp});
    } else if (name === 'pageerror') {
      addError(parsePageError(data));
    } else if (name === 'navigationaborted') {
      page._navigationAborted = data;
    } else if (name === 'navigation' || name === 'samedocument') {
      const {url, urlFragment = ''} = data.frame || data;
      page._navigations++;
      if (name === 'navigation') {
        page._generation++;
        page._clearDocumentCallbacks();
        sockets.close();
        page._networkNavigated(data);
        page._remotes.clear();
        page._loader = data.frame?.loaderId ?? data.navigationId;
        page._loadStates.clear();
        messages.navigated();
        errors.navigated();
      }
      if (url) {
        page.mainFrame()._url = url + urlFragment;
        page._emitFrame('framenavigated',page.mainFrame());
      }
    } else if (name === 'load' || name.toLowerCase() === 'domcontentloaded') {
      page._loadStates.add(name.toLowerCase());
      if (name === 'load') page._context._emit('pageload',page);
      page._emit(name.toLowerCase(),page);
    }
  };
}
