import { installEvents } from './events.js';
import { TimeoutError, throwIfAborted } from './errors.js';

const CLOSED = 'Target page, context or browser has been closed';

// A reply or event can arrive while no other command reads the browser pipe.
// One loop serves every session, and stops once nobody is waiting. A driver
// that pushes events delivers both on its own, polling would only delay them.
async function pump(driver) {
  if (driver.pushEvents) return;
  const active = () => [...driver.sessions.values()].some(session => session._active());
  if (driver.sessionPump || !active()) return;
  driver.sessionPump = true;
  try {
    while (active()) {
      let more;
      try { more = await driver.detached(() => active() ? driver.send('cdp.poll') : ''); }
      catch (error) { for (const session of [...driver.sessions.values()]) session._fail(error); }
      if (!more) await new Promise(resolve => setTimeout(resolve, 12));
    }
  } finally { driver.sessionPump = false; }
}

/** A raw protocol session with a page, frame or browser started by this client. */
export class CDPSession {
  #driver;
  #id;
  #pending = new Map();
  #next = 0;
  #closed = false;

  constructor(driver, id, page) {
    this.#driver = driver;
    this.#id = id;
    this._page = page;
    installEvents(this, () => { queueMicrotask(() => pump(driver)); });
    driver.sessions.set(id, this);
  }

  send(method, params = {}, {timeout = 0, signal} = {}) {
    // Report the caller's stack, not the pipe callback that delivers the reply.
    const failure = new Error();
    Error.captureStackTrace(failure, this.send);
    const describe = (error, message = error.message) => {
      error.message = 'cdpSession.send: ' + message;
      error.stack = error.name + ': ' + error.message + failure.stack.slice(failure.stack.indexOf('\n'));
      return error;
    };
    return new Promise((resolve, reject) => {
      if (typeof method !== 'string') throw describe(TypeError('method: expected string, got ' + typeof method));
      if (params === null || typeof params !== 'object' || Array.isArray(params)) throw describe(TypeError('params: expected object'));
      if (!Number.isFinite(timeout) || timeout < 0) throw describe(TypeError('Expected a non-negative timeout'));
      throwIfAborted(signal);
      if (this.#closed) throw describe(Error(CLOSED));
      const token = String(++this.#next);
      const value = JSON.stringify({token, method, params});
      let timer;
      const settle = (done, result) => {
        if (!this.#pending.delete(token)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        done(result);
      };
      const fail = error => settle(reject, describe(error));
      const aborted = () => {
        try { throwIfAborted(signal); } catch (error) { settle(reject, error); }
      };
      this.#pending.set(token, {method, resolve:result => settle(resolve, result), reject:fail});
      signal?.addEventListener('abort', aborted, {once:true});
      if (timeout) timer = setTimeout(() => fail(new TimeoutError('Timeout ' + timeout + 'ms exceeded.')), timeout);
      if (method === 'Page.handleJavaScriptDialog' && this._page?._dialog?._handleCDP(this.#id, JSON.parse(value))) {
        void pump(this.#driver);
        return;
      }
      this.#driver.run(() => this.#pending.has(token) ? this.#driver.send('cdp.send', {selector:this.#id, value}) : '')
        .then(() => pump(this.#driver), fail);
    });
  }

  async detach() {
    await this.#driver.run(async () => {
      if (this.#closed) throw Error('cdpSession.detach: ' + CLOSED);
      await this.#driver.send('cdp.detach', {selector:this.#id});
    });
    this._didClose();
  }

  _active() { return this.#pending.size > 0 || this._eventNames().length > 0; }

  _fail(error) {
    const message = /closed the debugging pipe|has been closed/.test(error.message) ? CLOSED : error.message;
    for (const call of [...this.#pending.values()]) call.reject(Error(message));
    if (this._page) this._page._eventFailure = error;
  }

  _message({id, result, error, method, params, closed}) {
    if (closed) return this._didClose();
    if (id !== undefined) {
      // A timed out or aborted call has no entry, its late reply is dropped.
      const call = this.#pending.get(id);
      if (error === undefined) call?.resolve(result);
      else call?.reject(Error('Protocol error (' + call.method + '): ' + error));
      return;
    }
    this._emit(method, params);
    this._emit('event', {method, params});
  }

  _didClose() {
    if (this.#closed) return;
    this.#closed = true;
    this.#driver.sessions.delete(this.#id);
    for (const call of [...this.#pending.values()]) call.reject(Error(CLOSED));
    this._emit('close', this);
  }
}

export function closeSessions(driver, page) {
  for (const session of [...driver.sessions.values()])
    if (!page || session._page === page) session._didClose();
}

export function attachBrowser(driver) {
  return driver.run(async () => new CDPSession(driver, await driver.send('cdp.attachBrowser')));
}

export function attachPage(page, frame = '') {
  const driver = page._driver;
  return driver.run(async () => {
    if (page.isClosed()) throw Error(CLOSED);
    const id = await driver.send('cdp.attach', {context:page._context._id, page:page._id, selector:frame});
    return new CDPSession(driver, id, page);
  });
}

function flags(options, names) {
  if (options === null || typeof options !== 'object') throw TypeError('options: expected object');
  const result = {};
  for (const name of names) {
    if (options[name] === undefined) continue;
    if (typeof options[name] !== 'boolean') throw TypeError(name + ': expected boolean, got ' + typeof options[name]);
    result[name] = options[name];
  }
  return JSON.stringify(result);
}

export function installCoverage(page, request) {
  page._closeSessions = () => closeSessions(page._driver, page);
  // Only one client of a shared browser can collect each kind for a page.
  async function start(kind, value) {
    const shared = page._context?._browser?._shared;
    const run = () => request('coverage.start' + kind, '', value);
    await (shared && !page._coverage?.has(kind) ? shared.exclusively(kind + 'Coverage', page, kind + 'Coverage is already enabled', run) : run());
    (page._coverage ??= new Set()).add(kind);
  }
  async function stop(kind) {
    const result = JSON.parse(await request('coverage.stop' + kind));
    page._coverage?.delete(kind);
    await page._context?._browser?._shared?.release(kind + 'Coverage', page);
    return result;
  }
  page.coverage = {
    startJSCoverage: async (options = {}) => start('JS', flags(options, ['resetOnNavigation', 'reportAnonymousScripts'])),
    stopJSCoverage: () => stop('JS'),
    startCSSCoverage: async (options = {}) => start('CSS', flags(options, ['resetOnNavigation'])),
    stopCSSCoverage: () => stop('CSS'),
  };
}
