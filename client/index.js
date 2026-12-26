import { resolve } from 'node:path';
import { installEvents, installPageEvents } from './events.js';
import { waitForSelector } from './selector-wait.js';
import { checkEvaluationOptions, installHandles, ElementHandle, serializeArgument } from './handles.js';
import { installInput, pointerOptions, tapOptions } from './input.js';
import { installTracing } from './tracing.js';
import { initializeStorage, installPageStorage, installStorage, recordStorageOrigin } from './storage.js';
import { Queries, Locator, selectors, customEngines } from './locators.js';
export { selectors };
export { errors } from './errors.js';
import { installBindings, installContextBindings } from './bindings.js';
import { installCapture } from './capture.js';
import { installUploads } from './uploads.js';
export { request, APIResponse, APIRequestContext } from './api.js';
import { installRoutes } from './routes.js';
import { installNetwork, headerList, matchesURL as urlMatches } from './network.js';
import { TimeoutError } from './errors.js';
import { browserRequests } from './api.js';
import { Driver } from './driver.js';

function browserType(engine) {
  return {
    name: () => engine,
    async launch(options = {}) {
      const browser = new Browser({ ...options, engine });
      await browser._driver.ready();
      return browser;
    },
  };
}

export const chromium = browserType('chromium');
export const firefox = browserType('firefox');
export const webkit = browserType('webkit');

class Browser {
  _contexts = new Set();
  #closed = false;

  constructor(options) {
    const downloadsPath = options.downloadsPath ?? options.artifactsDir;
    if (downloadsPath !== undefined) this._downloadsPath = resolve(downloadsPath);
    installEvents(this);
    this._driver = new Driver(options, () => {
      this.#closed = true;
      for (const context of this._contexts)
        context._didClose();
      this._emit('disconnected', this);
    });
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1')
      this._channel = {killForTests: () => this._driver.close({abort:true})};
  }

  contexts() { return [...this._contexts]; }
  isClosed() { return this.#closed; }
  isConnected() { return !this.#closed; }

  async #createContext(owned, options = {}) {
    if (options.offline !== undefined && typeof options.offline !== 'boolean') throw TypeError('offline must be a boolean');
    const headers = options.extraHTTPHeaders && headerList(options.extraHTTPHeaders);
    const baseURL = options.baseURL === undefined ? undefined : new URL(options.baseURL).href;
    if (options.hasTouch !== undefined && typeof options.hasTouch !== 'boolean') throw TypeError('hasTouch must be a boolean');
    const emulation = {};
    for (const name of ['locale', 'timezoneId', 'userAgent']) {
      const option = options[name];
      if (option === undefined) continue;
      if (typeof option !== 'string') throw new TypeError(`${name} must be a string`);
      if (option) emulation[name] = option;
    }
    if (emulation.locale) Intl.getCanonicalLocales(emulation.locale);
    if (/[\0\r\n]/.test(emulation.userAgent ?? ''))
      throw new TypeError('userAgent contains invalid header characters');
    const settings = { ...emulation, downloadsPath:this._downloadsPath, acceptDownloads:options.acceptDownloads, hasTouch:options.hasTouch };
    const value = Object.values(settings).some(value => value !== undefined) ? JSON.stringify(settings) : '';
    const id = await this._driver.send('newContext', {value});
    const context = new BrowserContext(this, id, owned);
    // Chromium pauses new child renderers before their first script so the
    // driver can apply the context's settings. Drain those events even when
    // the test is waiting exclusively on a local server.
    context._watchTargets = this._driver.engine === 'chromium' && (options.hasTouch || Object.keys(emulation).length > 0);
    context._ignoreHTTPSErrors = options.ignoreHTTPSErrors === true;
    context._headers = headers;
    context._scriptsDisabled = options.javaScriptEnabled === false;
    context._baseURL = baseURL;
    try {
      await initializeStorage(context, options, (method, value) => this._driver.send(method, { context: id, value }));
      if (options.offline) await this._driver.send('setOffline', {context:id, value:'true'});
      this._contexts.add(context);
      return context;
    } catch (error) {
      await this._driver.send('closeContext', { context: id }).catch(() => {});
      throw error;
    }
  }

  newContext(options) {
    return this._driver.run(() => this.#createContext(false, options));
  }

  newPage(options) {
    return this._driver.run(async () => {
      const context = await this.#createContext(true, options);
      try {
        return await context._createPage();
      } catch (error) {
        await context._close().catch(() => {});
        throw error;
      }
    });
  }

  close() {
    for (const context of this._contexts) for (const page of context.pages()) page._beginClose();
    return this._driver.close();
  }
}

class BrowserContext {
  _pages = new Set();

  constructor(browser, id, owned) {
    installEvents(this, name => { for (const page of this._pages) page._listen(name); });
    this._browser = browser;
    this._driver = browser._driver;
    this._id = id;
    this._owned = owned;
    this.request = browserRequests(this);
    installContextBindings(this);
    installRoutes(this);
    for (const install of [installStorage, installTracing]) install(this, (method, value) => this._driver.contextCommand(this, method, value, () => {
      if (this.isClosed()) throw Error('Context is closed');
      return this._driver.send(method, {context:this._id, value});
    }));
  }

  browser() { return this._browser; }
  pages() { return [...this._pages]; }
  setDefaultTimeout(value) { this._timeout = checkedTimeout(value); }
  setDefaultNavigationTimeout(value) { this._navigationTimeout = checkedTimeout(value); }
  async setExtraHTTPHeaders(headers) {
    const next = headerList(headers);
    return this._driver.run(async () => {
      if (this.isClosed()) throw Error('Context is closed');
      for (const page of this._pages) await page._applyHeaders(next);
      this._headers = next;
    });
  }
  async setOffline(offline) {
    if (typeof offline !== 'boolean') throw new TypeError('offline must be a boolean');
    await this._driver.run(() => {
      if (this.isClosed()) throw Error('Context is closed');
      return this._driver.send('setOffline', { context: this._id, value: JSON.stringify(offline) });
    });
  }
  isClosed() { return !this._browser._contexts.has(this); }

  newPage() {
    return this._driver.run(() => {
      if (this._owned)
        throw new Error('Use browser.newContext() to create multiple pages');
      return this._createPage();
    }).then(async page => {
      try { await page._bindingSetup; }
      catch (error) { await page.close().catch(() => {}); throw error; }
      return page;
    });
  }

  async _createPage() {
    if (this.isClosed())
      throw new Error('Context is closed');
    const id = await this._driver.send('newPage', { context: this._id });
    const page = this._addPage(id);
    if (this._routes.length) await page._syncRoutes();
    if (this._ignoreHTTPSErrors) await this._driver.send('network.ignoreHTTPSErrors',{context:this._id,page:id});
    if (this._headers) await page._applyHeaders(this._headers);
    return page;
  }

  _addPage(id, opener = null) {
    const page = new Page(this, id, opener);
    this._pages.add(page);
    if (this._watchTargets) page._listen();
    if (opener && this._routes.length) {
      page._routing = {context:true,page:false};
      page._refreshRoutes();
    }
    const announce = () => {
      this._emit('page',page);
      for (const name of this._eventNames()) page._listen(name);
    };
    const setup = this._setupBindings(page);
    if (setup) {
      page._bindingSetup = setup.then(announce);
      page._bindingSetup.catch(error => { page._eventFailure = error; });
    } else announce();
    return page;
  }

  close() {
    for (const page of this._pages) page._beginClose();
    return this._driver.run(() => this._close());
  }

  async _close() {
    if (this.isClosed())
      return;
    await this._driver.send('closeContext', { context: this._id });
    this._didClose();
  }

  _didClose() {
    if (this.isClosed()) return;
    this._browser._contexts.delete(this);
    for (const page of this._pages) {
      this._pages.delete(page);
      page._closed();
      this._driver.routes.delete(page._id);
      this._driver.pages.delete(page._id);
    }
    this._emit('close',this);
  }
}

class Page extends Queries {
  constructor(context, id, opener) {
    super();
    this._context = context;
    this.request = context.request;
    this._opener = opener;
    this._navigations = 0;
    this._generation = 0;
    this._loadStates = new Set(['domcontentloaded', 'load']);
    this._driver = context._driver;
    this._id = id;
    this._driver.pages.set(id, this);
    const request = this.#request.bind(this);
    installHandles(this, request);
    installPageStorage(this);
    installInput(this, request);
    installCapture(this, request);
    installUploads(this, request);
    installBindings(this);
    installRoutes(this);
    installNetwork(this, request);
    installPageEvents(this, request);
  }

  context() { return this._context; }
  async opener() { return this._opener?.isClosed() ? null : this._opener; }
  isClosed() { return !this._context._pages.has(this); }

  #engines = '[]';
  async #send(method, selector, value) {
    if (this.isClosed())
      throw new Error('Page is closed');
    if (this._eventFailure && method !== 'closePage') {
      const error = this._eventFailure;
      this._eventFailure = undefined;
      throw error;
    }
    const custom = JSON.stringify(customEngines());
    if (custom !== this.#engines) {
      await this._driver.send('selectorEngines', {context:this._context._id, page:this._id, value:custom});
      this.#engines = custom;
    }
    if (this._framesDirty && method === 'frameTree') this._framesDirty = false;
    if (this._remotes.size) {
      // Only handle references can trigger adoption. Ignore IDs in user text and script source.
      const ids = new Set();
      if (selector?.startsWith('handle:')) ids.add(selector.slice(7));
      if (value?.includes('c:')) {
        for (const match of value.matchAll(/"(?:id|h)":"(c:\d+:)"/g)) ids.add(match[1]);
      }
      for (const id of ids) {
        const remote = this._remotes.get(id);
        if (!remote) continue;
        await this._driver.send('handle.adopt', {context:this._context._id, page:this._id, value:JSON.stringify({id,...remote})});
        this._remotes.delete(id);
      }
    }
    if (method === 'handle.evaluate' && this._context._scriptsDisabled && this._driver.engine === 'firefox')
      value = JSON.stringify({ ...JSON.parse(value), synchronous: true });
    const result = await this._driver.send(method, { context: this._context._id, page: this._id, selector, value });
    if (this._framesDirty && (method === 'handle.evaluate' || method === 'handle.poll')) {
      this._framesDirty = false;
      await this._driver.send('frameTree', {context:this._context._id, page:this._id});
    }
    return result;
  }

  async #request(method, selector, value) {
    if (this._initialRoute && method !== 'events') await this._initialRoute;
    return this._driver.run(() => this.#send(method, selector, value));
  }

  _refreshRoutes() {
    const routes = [...this._context._routes, ...this._routes];
    this._driver.routes.set(this._id, routes);
    this._listen();
  }

  async _syncRoutes() {
    if (this.isClosed() || this._closing) return;
    this._refreshRoutes();
    const state = {context:!!this._context._routes.length, page:!!this._routes.length};
    if (state.context === !!this._routing?.context && state.page === !!this._routing?.page) return;
    await this.#send('setRoutes', '', JSON.stringify(state));
    this._routing = state;
  }

  async snapshot() { return JSON.parse(await this.#request("snapshot")); }
  async bringToFront() { await this.#request('bringToFront'); }
  async requestGC() { await this.#request('requestGC'); }
  _enableBindings() { return this.#request('enableBindings'); }
  goto(url, options) {
    if (this._context._baseURL) url = new URL(url,this._context._baseURL).href;
    const navigation = this.#navigate('goto', url, options).catch(error => {
      if (error instanceof TimeoutError) error.message += '\nCall log:\n  - navigating to "' + url + '", waiting until "' + (options?.waitUntil ?? 'load') + '"';
      throw error;
    });
    if ((options?.waitUntil ?? 'load') === 'load') {
      this._pendingLoad = navigation;
      return navigation.finally(() => {
        if (this._pendingLoad === navigation) this._pendingLoad = undefined;
      });
    }
    return navigation;
  }
  addScriptTag(options) { return addTag(this,'script',options); }
  addStyleTag(options) { return addTag(this,'style',options); }
  async setContent(html, options) {
    await this.#withNavigationTimeout(this.setContent, options, async wait => {
      const result = await this._driver.run(() => {
        this._loadStates.clear();
        return this.#send('setContent', '', html);
      });
      if (result === 'content') {
        await wait(() => true);
        await this._refreshDocument();
      }
    });
  }
  reload(options) { return this.#navigate('reload', '', options); }
  goBack(options) { return this.#navigate('goBack', '', options); }
  goForward(options) { return this.#navigate('goForward', '', options); }

  // Snapshot at command dispatch, before any interleaved protocol events.
  // Never occupy the serialized driver queue while waiting for load.
  async #navigate(method, value, options) {
    return this.#withNavigationTimeout(this[method], options, async wait => {
      let generation, navigations, previous, aborted, previousDownload;
      const result = await this._driver.run(() => {
        generation = this._generation;
        navigations = this._navigations;
        previous = this._documentRequest;
        aborted = this._navigationAborted;
        previousDownload = this._downloadRequest;
        return this.#send(method, '', value);
      });
      if (result === 'empty') return null;
      if (result.startsWith('navigation:')) {
        const loader = result.slice('navigation:'.length);
        let committed = false;
        await wait(() => {
          // A client redirect after the requested commit is a new document.
          // Keep waiting for its lifecycle instead of rejecting an earlier commit.
          if (committed) return true;
          const download = this._downloadRequest;
          if ((this._documentRequest !== previous && this._documentRequest?._download) ||
              (download && download !== previousDownload && loader && (download._id === loader || download._loader === loader)))
            throw Error('Download is starting');
          const error = this._navigationAborted;
          if (error !== aborted && loader && (error.navigationId ?? error.loaderId) === loader)
            throw Error(method + ': Navigation failed: ' + (error.errorText ?? error.error));
          const failure = this._documentRequest !== previous && this._documentRequest?.failure();
          if (failure) throw Error(method + ': Navigation failed: ' + failure.errorText);
          if (loader && this._generation !== generation && this._loader !== loader)
            throw Error(method + ': Navigation interrupted by another navigation');
          if (loader) return committed = this._loader === loader && this._generation !== generation;
          // A pushState during reload cannot commit the replacement document.
          return method === 'reload' ? this._generation !== generation : this._navigations !== navigations;
        });
        await this._refreshDocument();
      }
      return previous === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
    });
  }
  async _applyHeaders(contextHeaders = this._context._headers, pageHeaders = this._headers) {
    const merged = new Map();
    for (const field of [...(contextHeaders || []), ...(pageHeaders || [])]) merged.set(field.name.toLowerCase(), field);
    await this.#send('network.headers', '', JSON.stringify([...merged.values()]));
  }
  async setExtraHTTPHeaders(headers) {
    const next = headerList(headers);
    return this._driver.run(async () => {
      await this._applyHeaders(this._context._headers,next);
      this._headers = next;
    });
  }
  async addInitScript(fn, arg, options, initial = false) {
    if (options?.exposeFunctions) return this._callbackScript(fn, arg, initial);
    let source;
    if (typeof fn === 'function') source = '(' + fn + ')(' + (JSON.stringify(arg) ?? 'undefined') + ')';
    else if (typeof fn === 'string') source = fn;
    else if (fn?.path) source = await (await import('node:fs/promises')).readFile(fn.path, 'utf8');
    else source = fn?.content;
    if (typeof source !== 'string') throw TypeError('Either path or content property must be present');
    const id = await this.#request('initScript', '', source);
    let disposed = false;
    const dispose = async () => {
      if (disposed || this.isClosed()) return;
      await this.#request('removeInitScript', '', id);
      disposed = true;
    };
    if (initial) {
      try { await this.evaluate(source); }
      catch (error) { await dispose().catch(() => {}); throw error; }
    }
    return {dispose,[Symbol.asyncDispose]:dispose};
  }
  title() { return this.#request('title'); }
  urlAsync() { return this.#request('url'); }
  content(options) {
    return options?.includeShadow ? this._frameContent(this.mainFrame(), true) : this.#request('content');
  }
  async press(selector, key, options = {}) {
    if (options.delay) await this.#request('pressDelayed',selector,JSON.stringify({text:key, delay:options.delay}));
    else await this.#request('press',selector,key);
  }
  async type(selector, text, {delay=0} = {}) {
    if (typeof text !== 'string') throw TypeError('Expected text');
    await this.#request('type',selector,JSON.stringify({text,delay}));
  }
  _navigateChild(id, url) { return this.#request('frame.goto', id, url); }
  async dblclick(selector) { await this.#request('dblclick', selector); }
  async tap(selector, options = {}) {
    if (typeof selector !== 'string') throw new TypeError('Expected string selector');
    const payload = tapOptions(options);
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const deadline = performance.now() + timeout;
    let status = 'waiting for page';
    for (;;) {
      const result = await this._driver.run(() => {
        const remaining = deadline - performance.now();
        if (timeout && remaining <= 0) return status;
        const slice = timeout ? Math.min(100, Math.ceil(remaining)) : 100;
        return this.#send('tap', selector, JSON.stringify({ ...payload, slice }));
      });
      if (!result) return;
      if (result !== 'tap point was not ready in time' || status === 'waiting for page') status = result;
      const remaining = deadline - performance.now();
      if (timeout && remaining <= 0)
        throw new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting to tap ' + selector + ': ' + status);
      await new Promise(resolve => setTimeout(resolve, timeout ? Math.min(15, remaining) : 15));
    }
  }
  async #action(method, selector, options, timeout, end, frame) {
    const payload = method === 'focus' || method === 'blur' ? {} : pointerOptions(options, method);
    if (method === 'click' && options.modifiers !== undefined) {
      if (!Array.isArray(options.modifiers)) throw TypeError('Expected an array of click modifiers');
      payload.modifiers = options.modifiers;
    }
    const hasOptions = !!frame || Object.keys(payload).length > 0;
    // During a native drag WebKit can delay animation frames. Avoid repeating
    // a delivered mouse move while waiting for the two stability samples.
    const interval = method === 'hover' ? 500 : 100;
    for (;;) {
      const slice = timeout ? Math.min(interval, Math.max(1, Math.ceil(end - performance.now()))) : interval;
      if (frame) {
        if (this._framesDirty) await this._refreshDocument();
        if (frame.isDetached()) throw Error('Frame was detached');
        payload.framePath = frame._path.join('.');
      }
      const before = this._documentRequest;
      const value = hasOptions ? JSON.stringify({...payload, timeout:slice}) : slice === 100 ? '' : String(slice);
      const retry = await this.#request(method, selector, value);
      if (!retry) {
        // Binding callbacks triggered by native events run outside the driver's queue.
        await this._bindingDispatch;
        return before;
      }
      if (timeout && performance.now() >= end)
        throw new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting for ' + selector + ': ' + retry);
    }
  }
  async click(selector, options = {}, frame) {
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const end = performance.now() + timeout;
    const before = await this.#action('click', selector, options, timeout, end, frame);
    if (options.noWaitAfter || this._documentRequest === before) return;
    // A response can precede the history commit. Allow a request handler to
    // cancel this navigation (for example by starting a reload) in the meantime.
    const request = this._documentRequest;
    const remaining = timeout ? Math.max(1, end - performance.now()) : 0;
    await this.#withNavigationTimeout(this.click, {waitUntil:'commit',timeout:remaining}, wait =>
      wait(() => this._generation !== request._generation || request._download || request.failure() ||
        [204,205].includes(request.existingResponse()?.status())));
  }
  setDefaultTimeout(value) { this._timeout = checkedTimeout(value); }
  setDefaultNavigationTimeout(value) { this._navigationTimeout = checkedTimeout(value); }
  async #control(method, selector, payload, options) {
    const timeout = checkedTimeout(options?.timeout ?? this._timeout ?? this._context._timeout ?? 3000);
    const start = performance.now();
    for (;;) {
      let result;
      try { result = await this.#request(method, selector, payload); }
      catch (err) {
        const detail = err.message.slice(method.length + 2).split('\n    at ')[0];
        err.message = method + ': ' + (/^\w*Error:/.test(detail) ? detail : 'Error: ' + detail) + '\nCall log:\n  - waiting for ' + this.locator(selector);
        throw err;
      }
      if (!result.startsWith('~')) return result;
      if (timeout && performance.now() - start >= timeout)
        throw Error(method + ': Timeout ' + timeout + 'ms exceeded\nCall log:\n  - ' + result.slice(1));
    }
  }
  async fill(selector, value, options = {}) {
    if (typeof value !== 'string') throw TypeError('value: expected string, got ' + typeof value);
    await this.#control(options.force ? 'fillForce' : 'fill', selector, value, options);
  }
  async selectOption(selector, values, options = {}) {
    const list = values === null ? [] : Array.isArray(values) ? values : [values];
    const payload = list.map((v, i) => {
      if (v instanceof ElementHandle) return {handle:serializeArgument(v,this).h};
      if (typeof v === 'string') return {valueOrLabel:v};
      const label = 'options[' + i + ']';
      if (!v || typeof v !== 'object') throw TypeError(label + ': expected object, got ' + (v === null ? 'null' : typeof v));
      const entry = {};
      for (const key of ['label','value','index']) {
        if (v[key] === undefined) continue;
        if (key === 'index' ? !Number.isInteger(v[key]) : typeof v[key] !== 'string')
          throw TypeError(label + '.' + key + ': expected ' + (key === 'index' ? 'integer' : 'string') + ', got ' + typeof v[key]);
        entry[key] = v[key];
      }
      return entry;
    });
    return JSON.parse(await this.#control(options.force ? 'force.selectOption' : 'control.selectOption', selector, JSON.stringify(payload), options));
  }
  async selectText(selector, options) { await this.#control('control.selectText',selector,'{}',options); }
  async scrollIntoViewIfNeeded(selector, options) { await this.#control('control.scroll',selector,'{}',options); }
  async dispatchEvent(selector, type, init = {}, options) {
    if (selector.includes('internal:control=')) {
      const element = await this.waitForSelector(selector, {...options, strict:true, state:'attached'});
      try { return await element.dispatchEvent(type, init); }
      finally { await element.dispose(); }
    }
    const encoded = serializeArgument(init, this);
    const payload = containsHandles(encoded) ? {type,encoded} : {type,init};
    await this.#control('control.dispatchEvent', selector, JSON.stringify(payload), options);
  }
  #nextAriaFrame = 0;
  ariaSnapshot(selector, options) { return this.#ariaSnapshot('ariaSnapshot', selector, options); }
  ariaSnapshotJSON(selector, options) { return this.#ariaSnapshot('ariaSnapshotJSON', selector, options); }
  async #ariaSnapshot(method, selector, options = {}) {
    if (typeof selector !== 'string') {
      options = selector || {};
      selector = 'body, frameset, :root:not(html) >> nth=0';
    }
    const payload = JSON.stringify({...options, nextFrame:this.#nextAriaFrame});
    const result = await this.#control('control.' + method, selector, payload, options);
    if (options.mode !== 'ai') return method === 'ariaSnapshotJSON' ? JSON.parse(result) : result;
    const {snapshot, nextFrame} = JSON.parse(result);
    this.#nextAriaFrame = Math.max(this.#nextAriaFrame, nextFrame);
    return snapshot;
  }
  getByRef(ref) {
    if (typeof ref !== 'string' || !/^(?:f\d+)?e\d+$/.test(ref)) throw TypeError('Invalid ARIA snapshot reference');
    return this.locator('aria-ref=' + ref);
  }
  async _normalizeAriaSnapshotRef(ref) {
    const {selector, display} = JSON.parse(await this.#control('control.ariaSnapshotRef', ref, '{}'));
    return this._query(selector, display);
  }
  _selectorVisible(handle) { return this.isVisible('handle:' + serializeArgument(handle, this).h); }
  waitForSelector(selector, options) { return waitForSelector(this, this, selector, options); }
  async waitForTimeout(ms) { await new Promise(resolve => setTimeout(resolve, ms)); }
  async #withNavigationTimeout(api, {waitUntil = 'load', timeout = this._navigationTimeout ?? this._timeout ?? this._context._navigationTimeout ?? this._context._timeout ?? 30000} = {}, run) {
    checkedTimeout(timeout);
    if (!['load','commit','domcontentloaded','networkidle'].includes(waitUntil)) {
      const field = api === this.waitForLoadState ? 'state' : 'waitUntil';
      throw Error(field + ': expected one of (load|domcontentloaded|networkidle|commit)');
    }
    const failure = new TimeoutError((api === this.goto ? 'page.goto: ' : '') + 'Timeout ' + timeout + 'ms exceeded.');
    Error.captureStackTrace(failure, api);
    let expired = false, timer;
    const wait = async matches => {
      for (;;) {
        if (expired) throw failure;
        if (this._closing || this.isClosed()) throw Error('Target page, context or browser has been closed');
        if (matches() && (waitUntil === 'commit' || this._loadStates.has(waitUntil) ||
            (waitUntil === 'networkidle' && this._networkIdle()))) return;
        await this.#request('events');
      }
    };
    try {
      if (!timeout) return await run(wait);
      return await Promise.race([run(wait), new Promise((_,reject) => {
        timer = setTimeout(() => { expired = true; reject(failure); }, timeout);
      })]);
    } catch (error) {
      if (error !== failure && error instanceof Error)
        error.stack += '\n' + failure.stack.split('\n').slice(1).join('\n');
      throw error;
    } finally { clearTimeout(timer); }
  }
  #urlMatches(pattern) {
    if (typeof pattern === 'string' && !pattern.startsWith('*') && this._context._baseURL)
      pattern = new URL(pattern, this._context._baseURL).href;
    return urlMatches(pattern, this.url());
  }
  async waitForURL(pattern, options) {
    await this.#withNavigationTimeout(this.waitForURL, options, wait => wait(() => this.#urlMatches(pattern)));
  }
  async waitForLoadState(state = 'load', options) {
    await this.#withNavigationTimeout(this.waitForLoadState, {...options, waitUntil:state}, async wait => {
      // The first popup may already have loaded before its session attached.
      if (this._opener && !this._generation) {
        const ready = await this.evaluate(() => [document.readyState, location.href]).catch(e => {
          if (!/navigation|destroyed|context with id/.test(e.message)) throw e;
        });
        if (ready && !this._generation) {
          this.mainFrame()._url = ready[1];
          this._loadStates.clear();
          if (ready[0] !== 'loading') this._loadStates.add('domcontentloaded');
          if (ready[0] === 'complete') this._loadStates.add('load');
        }
      }
      await wait(() => !this._opener || this.url() !== 'about:blank' ||
        !this._documentRequest?._initialPopup || !!this._documentRequest.failure());
    });
  }
  async waitForNavigation(options = {}) {
    const before = this._navigations;
    const previous = this._documentRequest;
    const aborted = this._navigationAborted;
    const visited = [];
    let last = before;
    try {
      await this.#withNavigationTimeout(this.waitForNavigation, options, wait => wait(() => {
        if (last !== this._navigations) {
          last = this._navigations;
          if (visited.length === 20) visited.shift();
          visited.push(this.url());
        }
        const request = this._documentRequest;
        const failure = this._navigationAborted;
        if (failure && failure !== aborted) throw Error(failure.errorText ?? failure.error);
        if (request && request !== previous && request.failure()) throw Error(request.failure().errorText);
        return last !== before && (options.url === undefined || this.#urlMatches(options.url));
      }));
    } catch (error) {
      throw navigationError(error, options, visited);
    }
    return previous === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
  }
  textContent(selector) { return this.#request('textContent', selector); }
  inputValue(selector) { return this.#request('inputValue', selector); }
  async _expect(selector, state, value) { await this.#request('assert.' + state, selector, value); }
  async expectText(selector, value) { await this.#request('expectText', selector, value); }

  async count(selector) {
    const result = await this.#request('count', selector);
    if (!/^\d+$/.test(result) || !Number.isSafeInteger(Number(result)))
      throw new Error('Invalid count from Blood driver');
    return Number(result);
  }

  async isVisible(selector) {
    const result = await this.#request('isVisible', selector);
    if (result !== 'true' && result !== 'false')
      throw new Error('Invalid visibility from Blood driver');
    return result === 'true';
  }

  async innerHTML(selector) { return await this.#request('innerHTML', selector); }
  async innerText(selector) { return await this.#request('innerText', selector); }
  async isChecked(selector) { return JSON.parse(await this.#request('isChecked', selector)); }
  async isEnabled(selector) { return JSON.parse(await this.#request('isEnabled', selector)); }
  async isDisabled(selector) { return JSON.parse(await this.#request('isDisabled', selector)); }
  async isEditable(selector) { return JSON.parse(await this.#request('isEditable', selector)); }
  async allTextContents(selector) { return JSON.parse(await this.#request('allTextContents', selector)); }
  async allInnerTexts(selector) { return JSON.parse(await this.#request('allInnerTexts', selector)); }
  async getAttribute(selector, name) { return JSON.parse(await this.#request('getAttribute', selector, name)); }
  async boundingBox(selector) { return JSON.parse(await this.#request('boundingBox', selector)); }
  async #elementAction(method, selector, options = {}) {
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 3000);
    await this.#action(method, selector, options, timeout, performance.now() + timeout);
  }
  hover(selector, options) { return this.#elementAction('hover', selector, options); }
  focus(selector, options) { return this.#elementAction('focus', selector, options); }
  blur(selector, options) { return this.#elementAction('blur', selector, options); }
  check(selector, options) { return this.#elementAction('check', selector, options); }
  uncheck(selector, options) { return this.#elementAction('uncheck', selector, options); }

  _query(selector, display, opts) { return new Locator(this.mainFrame(), selector, display, opts); }
  mainFrame() { return this._mainFrame ??= new Frame(this); }
  frames() { return [this.mainFrame(), ...(this._children || [])]; }
  url() { return this.mainFrame().url(); }
  frame(options) {
    if (typeof options === 'string') options = {name:options};
    return this.frames().find(frame => (options.name === undefined || frame.name() === options.name) &&
      (options.url === undefined || urlMatches(options.url,frame.url()))) || null;
  }
  _refreshDocument() { return this.#request('frameTree'); }
  _emitFrame(name, frame) {
    this._context._emit(name, frame);
    this._emit(name, frame);
  }
  _attachFrame(id, parentId, path) {
    if (this._networkFrames.has(id)) return;
    // The top document can still be waiting on a subframe's first response.
    // Publish the inspector's identity now and refine its DOM position later.
    const parent = this._networkFrames.get(parentId) ?? this.mainFrame();
    const frame = new Frame(this);
    frame._id = id;
    frame._parent = parent;
    frame._url = '';
    frame._path = path;
    frame._prefix = parent._prefix + 'iframe, frame >> nth=' + path.at(-1) + ' >> internal:control=enter-frame >> ';
    (this._children ??= []).push(frame);
    this._networkFrames.set(id, frame);
    this._emitFrame('frameattached',frame);
  }
  _detachFrame(id) {
    const frame = this._networkFrames.get(id);
    if (!frame) return;
    for (const child of frame.childFrames()) this._detachFrame(child._id);
    this._framePaths.delete(id);
    this._networkFrames.delete(id);
    this._children = this._children.filter(item => item !== frame);
    this._emitFrame('framedetached',frame);
  }
  _document({url, main, groups}) {
    this._framesDirty = false;
    const root = this.mainFrame();
    root._url = url;
    recordStorageOrigin(this._context, url);
    root._id = main;
    const previous = new Map((this._children || []).map(frame => [frame._id,frame]));
    const all = [root];
    const attached = [], navigated = [];
    const known = new Map([[main,root]]);
    const add = (id, parent, index, slot, name, url, remote) => {
      const current = previous.get(id);
      const frame = current ?? new Frame(this);
      if (!current) attached.push(frame);
      if (!current || current._url !== url) navigated.push(frame);
      frame._id = id;
      frame._parent = parent;
      frame._name = name;
      frame._url = url;
      recordStorageOrigin(this._context, url);
      frame._remote = remote || !!parent._remote;
      frame._prefix = parent._prefix + 'iframe, frame >> nth=' + index + ' >> internal:control=enter-frame >> ';
      frame._path = [...parent._path,slot];
      all.push(frame);
      previous.delete(id);
      known.set(id,frame);
      return frame;
    };
    for (const {main,ids,frames} of groups) {
      const local = [known.get(main)];
      for (const [i,entry] of frames.entries()) {
        const {parent,index,slot,name,url,opaque,initial} = entry;
        // An interrupted javascript: load can leave the initial empty document
        // accessible without committing a navigation.
        const address = initial && this._driver.engine !== 'webkit' ? '' : url;
        local.push(add(ids[i],local[parent],index,slot,name,address,opaque));
      }
    }
    // Closed shadow roots are invisible to document queries. The inspector
    // still reports the child and can resolve its owner and execution world.
    for (const [id,path] of this._framePaths) {
      if (known.has(id) || id === main) continue;
      const parent = path.slice(0,-1).reduce((parent,i) => all.filter(f => f._parent === parent)[i],root);
      if (parent) add(id,parent,path.at(-1),path.at(-1),'','about:blank',true);
    }
    this._children = all.slice(1);
    this._networkFrames.clear();
    for (const frame of this._children) this._networkFrames.set(frame._id,frame);
    for (const frame of [...previous.values()].reverse()) this._emitFrame('framedetached',frame);
    for (const frame of attached) this._emitFrame('frameattached',frame);
    for (const frame of navigated) this._emitFrame('framenavigated',frame);
  }
  async addLocatorHandler(locator, handler, {times = Infinity, noWaitAfter = false} = {}) {
    if (locator.page() !== this) throw Error('Locator must belong to this page');
    if (typeof handler !== 'function') throw TypeError('Expected a locator handler function');
    if (times !== Infinity && (!Number.isSafeInteger(times) || times < 1))
      throw TypeError('times must be a positive integer');
    (this._locatorHandlers ??= new Map()).set(locator, {handler, times, noWaitAfter});
  }
  async removeLocatorHandler(locator) { this._locatorHandlers?.delete(locator); }

  async _assert(options, selector = ':root') {
    await this.#request('expect', selector, JSON.stringify({isNot: false, ...options}));
  }
  async isHidden(selector) { return !await this.isVisible(selector); }
  setChecked(selector, value, options) { return value ? this.check(selector, options) : this.uncheck(selector, options); }

  close({reason} = {}) {
    this._closeReason ??= reason;
    this._beginClose();
    return this._driver.run(async () => {
      if (this.isClosed())
        return;
      if (this._context._owned && !this._opener)
        return this._context._close();
      await this.#send('closePage');
      this._driver.routes.delete(this._id);
      this._driver.pages.delete(this._id);
      this._context._pages.delete(this);
      this._closed();
    });
  }
}
function containsHandles(value) {
  if (!value || typeof value !== 'object') return false;
  return Object.hasOwn(value,'h') || Object.values(value).some(containsHandles);
}

async function addTag(frame, kind, options) {
  if (!options || typeof options !== 'object' ||
      ['url','content','path'].filter(key => options[key] !== undefined).length !== 1)
    throw Error('Provide an object with a `url`, `path` or `content` property');
  const {url,type,path} = options;
  let content = options.content;
  if (path !== undefined) {
    content = await (await import('node:fs/promises')).readFile(path,'utf8');
    const name = path.replace(/[\n\r]/g, '');
    content += kind === 'script' ? '\n//# sourceURL=' + name : '\n/*# sourceURL=' + name.replaceAll('*/','') + '*/';
  }
  return frame.evaluateHandle(async ({kind,url,type,content}) => {
    const script = kind === 'script';
    const node = document.createElement(script ? 'script' : url ? 'link' : 'style');
    if (script) {
      node.type = type || 'text/javascript';
      if (url) node.src = url;
      else node.text = content;
    } else if (url) { node.rel = 'stylesheet'; node.href = url; }
    else node.textContent = content;
    let violation;
    const csp = event => {
      if (event.effectiveDirective.startsWith(kind+'-src'))
        violation = Error('Refused to load ' + kind + ' due to Content Security Policy');
    };
    document.addEventListener('securitypolicyviolation', csp);
    try {
      if (url) {
        await new Promise((resolve,reject) => {
          node.onload = resolve;
          node.onerror = () => reject(Error('Error loading ' + kind + ' at ' + (url || 'inline module')));
          document.head.appendChild(node);
        });
      } else {
        document.head.appendChild(node);
        await new Promise(resolve => setTimeout(resolve,0));
      }
      if (violation) throw violation;
      return node;
    } finally { document.removeEventListener('securitypolicyviolation',csp); }
  },{kind,url,type,content});
}

function checkedTimeout(value) {
  if (!Number.isFinite(value) || value < 0) throw TypeError('Expected a non-negative timeout');
  return value;
}

function navigationError(error, options, visited) {
  const target = options.url === undefined ? '' : ' to ' +
    (typeof options.url === 'string' ? JSON.stringify(options.url) : String(options.url));
  const log = ['waiting for navigation' + target + ' until "' + (options.waitUntil ?? 'load') + '"',
    ...visited.map(url => 'navigated to "' + url + '"')];
  error.message += '\nCall log:\n  - ' + log.join('\n  - ');
  return error;
}

class Frame extends Queries {
  _path = [];
  #url = 'about:blank';
  #generation;
  _commits = 0;
  constructor(page) {
    super();
    this._frame = this;
    this._page = page;
    this._prefix = '';
    this._parent = null;
    this._name = '';
    this.#generation = page._generation;
  }
  get _url() { return this.#url; }
  set _url(url) {
    this.#url = url;
    // A renderer-initiated document replacement can precede the next tree
    // snapshot. Retire the previous children before publishing the new URL.
    const page = this._page;
    if (this._parent || this.#generation === page._generation) return;
    this.#generation = page._generation;
    const previous = page._children || [];
    page._children = [];
    for (const frame of previous.reverse()) page._emitFrame('framedetached',frame);
  }
  page() { return this._page; }
  url() { return this._url; }
  name() { return this._name; }
  parentFrame() { return this._parent; }
  title() { return this._parent ? this.evaluate(() => document.title) : this._page.title(); }
  content(options) {
    return this._parent ? this._page._frameContent(this, options?.includeShadow) : this._page.content(options);
  }
  waitForTimeout(ms) { return this._page.waitForTimeout(ms); }
  async goto(url, options = {}) {
    if (!this._parent) return this._page.goto(url, options);
    if (this.isDetached()) throw Error('Frame was detached');
    const before = this._documentRequest;
    const commit = this._commits;
    const target = new URL(url, this._page._context._baseURL).href;
    await this._page._navigateChild(this._id, target);
    await this.#waitForDocument(options, () => {
      const request = this._documentRequest;
      if (request && request !== before && request.failure()) throw Error(request.failure().errorText);
      return this._commits !== commit;
    });
    return before === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
  }
  async waitForNavigation(options = {}) {
    if (!this._parent) return this._page.waitForNavigation(options);
    const before = this._documentRequest;
    const commit = this._commits;
    let pattern = options.url;
    if (typeof pattern === 'string' && !pattern.startsWith('*') && this._page._context._baseURL)
      pattern = new URL(pattern, this._page._context._baseURL).href;
    try {
      await this.#waitForDocument(options, url => {
        const request = this._documentRequest;
        if (request && request !== before && request.failure()) throw Error(request.failure().errorText);
        return this._commits !== commit && (pattern === undefined || urlMatches(pattern, url));
      });
    } catch (error) {
      if (this.isDetached() || !this._page._networkFrames.has(this._id)) error.message = 'Navigating frame was detached';
      throw navigationError(error, options, commit === this._commits ? [] : [this.url()]);
    }
    return before === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
  }
  async waitForURL(pattern, options = {}) {
    if (!this._parent) return this._page.waitForURL(pattern, options);
    if (typeof pattern === 'string' && !pattern.startsWith('*') && this._page._context._baseURL)
      pattern = new URL(pattern, this._page._context._baseURL).href;
    return this.#waitForDocument(options, url => urlMatches(pattern, url));
  }
  async waitForLoadState(state = 'load', options = {}) {
    if (!this._parent) return this._page.waitForLoadState(state, options);
    return this.#waitForDocument({...options,waitUntil:state}, () => true);
  }
  async #waitForDocument({waitUntil = 'load', timeout}, matches) {
    const page = this._page;
    timeout = checkedTimeout(timeout ?? page._navigationTimeout ?? page._timeout ?? page._context._navigationTimeout ?? page._context._timeout ?? 30000);
    if (!['load','commit','domcontentloaded','networkidle'].includes(waitUntil)) throw TypeError('Unknown load state: ' + waitUntil);
    const end = performance.now() + timeout;
    for (;;) {
      if (this.isDetached() || page.isClosed()) throw Error('Frame was detached');
      if (timeout && performance.now() >= end) throw new TimeoutError('Timeout ' + timeout + 'ms exceeded.');
      if (page._framesDirty) await page._refreshDocument();
      const state = await this.evaluate(() => [location.href,document.readyState]).catch(error => {
        if (!/context|navigation|target navigated|detached/i.test(error.message)) throw error;
      });
      if (this.isDetached() || !page._networkFrames.has(this._id)) throw Error('Frame was detached');
      if (state && matches(state[0]) && (waitUntil === 'commit' || (waitUntil === 'load' && state[1] === 'complete') ||
          (waitUntil === 'domcontentloaded' && state[1] !== 'loading') ||
          (waitUntil === 'networkidle' && page._networkIdle()))) {
        this._url = state[0];
        return;
      }
      await page.waitForTimeout(15);
    }
  }
  click(selector, options) {
    if (!this._parent) return this._page.click(selector, options);
    if (this.isDetached()) return Promise.reject(Error('Frame was detached'));
    return this._page.click(selector, options, this);
  }
  press(selector, key, options) { return this._page.press(this._prefix + selector, key, options); }
  hover(selector, options) { return this._page.hover(this._prefix + selector, options); }
  fill(selector, value, options) { return this._page.fill(this._prefix + selector, value, options); }
  async isHidden(selector) { return !await this.isVisible(selector); }
  async frameElement() {
    if (!this._parent || this.isDetached()) throw Error('Frame has been detached.');
    await this._page._refreshDocument();
    if (this.isDetached()) throw Error('Frame has been detached.');
    return this._page._frameElement(this);
  }
  async $(selector, options) {
    if (this.isDetached()) throw Error('Frame was detached');
    if (!this._parent) return this._page.$(selector, options);
    return this._page._frameQuery(this,selector,false,options);
  }
  async $$(selector) {
    if (this.isDetached()) throw Error('Frame was detached');
    if (!this._parent) return this._page.$$(selector);
    return this._page._frameQuery(this,selector,true);
  }
  async $eval(selector, ...args) {
    if (args.length > 2) throw Error('Too many arguments');
    if (!this._parent) return this._page.$eval(selector,...args);
    return this._page._frameEvalOnSelector(this,selector,false,...args);
  }
  async $$eval(selector, ...args) {
    if (args.length > 2) throw Error('Too many arguments');
    if (!this._parent) return this._page.$$eval(selector,...args);
    return this._page._frameEvalOnSelector(this,selector,true,...args);
  }
  addScriptTag(options) { return addTag(this,'script',options); }
  addStyleTag(options) { return addTag(this,'style',options); }
  async evaluateHandle(fn, arg, options) {
    checkEvaluationOptions(arguments.length, options);
    if (!this._parent) return options ? this._page.evaluateHandle(fn, arg, options) : this._page.evaluateHandle(fn, arg);
    if (this.isDetached()) throw Error('Frame was detached');
    return this._page._evaluateInFrame(this, fn, arg, true, options);
  }
  waitForFunction(fn,arg,options) { return this._page._waitForFunction('',fn,arg,options,this._path); }
  waitForSelector(selector,options) { return this._page.waitForSelector(this._prefix + selector,options); }
  async setContent(html, options) {
    if (!this._parent) return this._page.setContent(html, options);
    if (this.isDetached()) throw Error('Frame was detached');
    return this.evaluate(html => {
      const doc = document;
      return new Promise(resolve => {
        doc.open(); window.addEventListener('load', () => resolve(), {once:true});
        doc.write(html); doc.close();
      });
    }, html);
  }
  async evaluate(fn, arg, options) {
    checkEvaluationOptions(arguments.length, options);
    if (!this._parent) return options ? this._page.evaluate(fn, arg, options) : this._page.evaluate(fn, arg);
    if (this.isDetached()) throw Error('Frame was detached');
    return this._page._evaluateInFrame(this, fn, arg, false, options);
  }
  childFrames() { return this._page.frames().filter(f => f._parent === this); }
  isDetached() { return !this._page.frames().includes(this); }
  _query(selector, display, opts) {
    return new Locator(this, this._prefix + selector, display, opts);
  }
}

// Resolve reads by the inspector's frame id. A sibling can change its index
// and a cross-origin document cannot be read from the top page.
for (const method of ['innerHTML', 'innerText', 'textContent', 'inputValue', 'getAttribute',
  'isVisible', 'isEnabled', 'isDisabled', 'isChecked', 'isEditable']) {
  Frame.prototype[method] = async function(selector, arg) {
    if (!this._parent) return this._page[method](selector, arg);
    const value = await this._page._frameRead(this, method, selector, method === 'getAttribute' ? arg : '');
    return method === 'getAttribute' || method.startsWith('is') ? JSON.parse(value) : value;
  };
}
