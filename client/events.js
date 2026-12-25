import { EventEmitter } from 'node:events';

export function installEvents(target, change = () => {}) {
  const events = new EventEmitter();
  events.setMaxListeners(0);
  target._emit = events.emit.bind(events);
  target.listenerCount = events.listenerCount.bind(events);
  target.listeners = events.listeners.bind(events);
  target._eventNames = () => events.eventNames();
  for (const method of ['on','once','addListener','removeListener','off']) {
    target[method] = (name, listener) => {
      events[method](name, listener);
      change(name);
      return target;
    };
  }
  target.removeAllListeners = async name => {
    const keys = name === undefined ? events.eventNames() : [name];
    for (const key of keys) {
      events.removeAllListeners(key);
      change(key);
    }
    return target;
  };
  target.waitForEvent = (name, opts = {}) => {
    if (typeof opts === 'function') opts = {predicate:opts};
    const timeout = opts.timeout ?? target._timeout ?? 30000;
    return new Promise((resolve, reject) => {
      let timer;
      function settle(done, value) {
        clearTimeout(timer);
        target.off(name, receive);
        events.off('close', closed);
        done(value);
      }
      async function receive(value) {
        try {
          if (!opts.predicate || await opts.predicate(value)) settle(resolve, value);
        } catch (e) { settle(reject,e); }
      }
      function closed() { settle(reject, Error('Target page, context or browser has been closed')); }
      if (timeout) timer = setTimeout(() => settle(reject, Error('Timeout ' + timeout + 'ms exceeded while waiting for event "' + name + '"')), timeout);
      if (name !== 'close') events.on('close', closed);
      target.on(name, receive);
    });
  };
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

function stringifyRemote(obj, engine) {
  if (Object.hasOwn(obj,'value') || obj.subtype === 'null') return String(obj.value ?? null);
  if (engine === 'firefox' && obj.subtype === 'array') return 'Array';
  if (engine === 'firefox' && obj.type === 'object' && !obj.subtype) return 'JSHandle@object';
  const props = obj.preview?.properties;
  if (obj.subtype === 'array' && props && engine !== 'firefox') {
    const array = [];
    let index = 0;
    for (const p of props) {
      if (!/^\d+$/.test(p.name)) continue;
      const gap = Number(p.name)-index;
      if (gap > 0) array.push(gap === 1 ? 'empty' : 'empty x ' + gap);
      array.push(p.type === 'string' ? JSON.stringify(p.value) : String(p.value));
      index = Number(p.name) + 1;
    }
    if (obj.preview.overflow) array.push('…');
    return '[' + array.join(', ') + ']';
  }
  return obj.unserializableValue ?? obj.description ?? obj.className ?? obj.type;
}

class ConsoleMessage {
  constructor(page, data) {
    this._page = page;
    const message = typeof data.message === 'object' ? data.message : data;
    const args = message.args || message.parameters || [];
    this._type = message.type === 'log' && message.level ? message.level : message.type || message.level || 'log';
    if (this._type === 'warn') this._type = 'warning';
    this._args = args;
    this._text = args.length ? args.map(a => stringifyRemote(a,page._driver.engine)).join(' ') : message.text || '';
    this._time = data.timestamp ?? Date.now();
    const loc = message.location ?? message.stackTrace?.callFrames?.[0] ?? message;
    this._location = {url:loc.url ?? '', lineNumber:loc.lineNumber ?? Math.max(0,(loc.line || 0)-1), columnNumber:loc.columnNumber ?? Math.max(0,(loc.column || 0)-1)};
  }
  page() { return this._page; }
  type() { return this._type; }
  text() { return this._text; }
  location() { return {...this._location}; }
  timestamp() { return this._time; }
}

const localEvents = new Set(['close','crash','page','disconnected']);
export function installPageEvents(page, request) {
  let chooser = false, pumping = false;
  const watched = () => !page.isClosed() && !page._closing &&
    [...page._eventNames(), ...page._context._eventNames()].some(k => !localEvents.has(k));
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
  const messages = [], errors = [];
  const remember = (array, entry) => {
    if (array.length === 200) array.shift();
    array.push(entry);
  };
  page.consoleMessages = async () => messages.slice();
  page.clearConsoleMessages = async () => { messages.length = 0; };
  page.pageErrors = async () => errors.slice();
  page.clearPageErrors = async () => { errors.length = 0; };
  page._beginClose = () => {
    page._closing = true;
    page._dialog?._close();
  };
  page._closed = () => {
    page._beginClose();
    page._emit('close', page);
    page._context._emit('pageclose', page);
  };
  page._signal = (signal, reply) => {
    if (signal.event === 'dialog') {
      const dialog = page._dialog = new Dialog(page, signal, reply);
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
      page._emit('filechooser',page._createFileChooser(signal));
      return;
    }
    const {name,data} = signal;
    if (name === 'dialogclosed') {
      const dialog = page._dialog;
      page._dialog = undefined;
      if (dialog) broadcast(name,dialog);
    } else if (name === 'console') {
      const message = new ConsoleMessage(page,data);
      remember(messages, message);
      broadcast('console',message);
    } else if (name === 'pageerror') {
      const details = data.exceptionDetails ?? data;
      const err = Error(details.exception?.description ?? details.message ?? details.text);
      remember(errors,err);
      page._emit('pageerror',err);
      page._context._emit('weberror',{page:() => page,error:() => err});
    } else if (name === 'navigation') {
      const frame = data.frame || data;
      if (!frame.parentId && frame.url) {
        page.mainFrame()._url = frame.url;
        page._emit('framenavigated',page.mainFrame());
      }
    } else if (name === 'load' || name.toLowerCase() === 'domcontentloaded') {
      page._emit(name.toLowerCase(),page);
    }
  };
}
