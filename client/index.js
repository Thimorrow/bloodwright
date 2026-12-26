import { installEvents, installPageEvents } from './events.js';
import { waitForSelector } from './selector-wait.js';
import { installHandles, ElementHandle, serializeArgument } from './handles.js';
import { installInput } from './input.js';
import { installTracing } from './tracing.js';
import { installStorage } from './storage.js';
import { Queries, Locator, selectors, customEngines } from './locators.js';
export { selectors };
export { errors } from './errors.js';
import { installBindings } from './bindings.js';
import { installCapture } from './capture.js';
import { installUploads } from './uploads.js';
export { request, APIResponse, APIRequestContext } from './api.js';
import { rule } from './routes.js';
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
    installEvents(this);
    this._driver = new Driver(options, () => {
      this.#closed = true;
      for (const context of this._contexts)
        context._didClose();
      this._emit('disconnected', this);
    });
  }

  contexts() { return [...this._contexts]; }
  isClosed() { return this.#closed; }
  isConnected() { return !this.#closed; }

  async #createContext(owned, options = {}) {
    const headers = options.extraHTTPHeaders && headerList(options.extraHTTPHeaders);
    const baseURL = options.baseURL === undefined ? undefined : new URL(options.baseURL).href;
    const id = await this._driver.send('newContext');
    const context = new BrowserContext(this, id, owned);
    context._ignoreHTTPSErrors = options.ignoreHTTPSErrors === true;
    context._headers = headers;
    context._baseURL = baseURL;
    this._contexts.add(context);
    return context;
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
    for (const install of [installStorage, installTracing]) install(this, (method, value) => this._driver.run(() => {
      if (this.isClosed()) throw Error('Context is closed');
      return this._driver.send(method, {context:this._id, value});
    }));
  }

  browser() { return this._browser; }
  pages() { return [...this._pages]; }
  setDefaultTimeout(value) { this._timeout = checkedTimeout(value); }
  async setExtraHTTPHeaders(headers) {
    const next = headerList(headers);
    return this._driver.run(async () => {
      if (this.isClosed()) throw Error('Context is closed');
      for (const page of this._pages) await page._applyHeaders(next);
      this._headers = next;
    });
  }
  isClosed() { return !this._browser._contexts.has(this); }

  newPage() {
    return this._driver.run(() => {
      if (this._owned)
        throw new Error('Use browser.newContext() to create multiple pages');
      return this._createPage();
    });
  }

  async _createPage() {
    if (this.isClosed())
      throw new Error('Context is closed');
    const id = await this._driver.send('newPage', { context: this._id });
    const page = this._addPage(id);
    if (this._ignoreHTTPSErrors) await this._driver.send('network.ignoreHTTPSErrors',{context:this._id,page:id});
    if (this._headers) await page._applyHeaders(this._headers);
    return page;
  }

  _addPage(id, opener = null) {
    const page = new Page(this, id, opener);
    this._pages.add(page);
    this._emit('page',page);
    for (const name of this._eventNames()) page._listen(name);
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
    this._loaded = true;
    this._driver = context._driver;
    this._id = id;
    this._driver.pages.set(id, this);
    const request = this.#request.bind(this);
    installHandles(this, request);
    installInput(this, request);
    installCapture(this, request);
    installUploads(this, request);
    installBindings(this);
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
    if (method === 'goto' || method === 'reload') {
      const before = this._documentRequest;
      await this._driver.send(method, {context:this._context._id, page:this._id, selector, value});
      return this._documentRequest === before ? null : this._documentRequest?.existingResponse() ?? null;
    }
    const result = await this._driver.send(method, { context: this._context._id, page: this._id, selector, value });
    if (this._framesDirty && (method === 'handle.evaluate' || method === 'handle.poll')) {
      this._framesDirty = false;
      await this._driver.send('frameTree', {context:this._context._id, page:this._id});
    }
    return result;
  }

  #request(method, selector, value) {
    return this._driver.run(() => this.#send(method, selector, value));
  }

  #updateRoutes(change) {
    return this._driver.run(async () => {
      const routes = change(this._driver.routes.get(this._id) || []);
      await this.#send('setRoutes', '', JSON.stringify(routes.length ? ['**'] : []));
      this._driver.routes.set(this._id, routes);
      this._listen();
    });
  }
  route(pattern, handler, options) { return this.#updateRoutes(rules => [...rules, rule(pattern, handler, options)]); }
  unroute(pattern, handler) {
    return this.#updateRoutes(rules => rules.filter(r => r.pattern !== pattern || (handler && r.handler !== handler)));
  }
  unrouteAll() { return this.#updateRoutes(() => []); }

  async snapshot() { return JSON.parse(await this.#request("snapshot")); }
  _enableBindings() { return this.#request('enableBindings'); }
  goto(url) {
    if (this._context._baseURL) url = new URL(url,this._context._baseURL).href;
    return this.#request('goto', '', url);
  }
  addScriptTag(options) { return addTag(this,'script',options); }
  addStyleTag(options) { return addTag(this,'style',options); }
  async setContent(html) { await this.#request('setContent', '', html); }
  reload() { return this.#request('reload'); }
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
  async addInitScript(fn, arg) {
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
    return {dispose,[Symbol.asyncDispose]:dispose};
  }
  title() { return this.#request('title'); }
  urlAsync() { return this.#request('url'); }
  content() { return this.#request('content'); }
  async press(selector, key, options = {}) {
    if (options.delay) await this.#request('pressDelayed',selector,JSON.stringify({text:key, delay:options.delay}));
    else await this.#request('press',selector,key);
  }
  async type(selector, text, {delay=0} = {}) {
    if (typeof text !== 'string') throw TypeError('Expected text');
    await this.#request('type',selector,JSON.stringify({text,delay}));
  }
  _frameClick(selector, path) { return this.#request('frame.click', selector, path.join('.')); }
  async dblclick(selector) { await this.#request('dblclick', selector); }
  async click(selector, {noWaitAfter = false,timeout = this._navigationTimeout ?? this._timeout ?? 30000} = {}) {
    const end = performance.now() + checkedTimeout(timeout);
    for (;;) {
      const slice = timeout ? Math.min(100, Math.max(1, Math.ceil(end - performance.now()))) : 100;
      const before = this._documentRequest;
      const retry = await this.#request('click', selector, slice === 100 ? '' : String(slice));
      if (!retry) {
        if (noWaitAfter || this._documentRequest === before) return;
        break;
      }
      if (timeout && performance.now() >= end)
        throw new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting for ' + selector + ': ' + retry);
    }
    let timer;
    const pending = this._documentRequest.response();
    if (!timeout) return void await pending;
    try {
      await Promise.race([pending,new Promise((_,reject) => {
        timer = setTimeout(() => reject(new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting for navigation')), Math.max(1, end - performance.now()));
      })]);
    } finally { clearTimeout(timer); }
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
  async waitForURL(pattern, {timeout = this._navigationTimeout ?? this._timeout ?? 30000} = {}) {
    const start = performance.now();
    for (;;) {
      try {
        const url = await this.urlAsync();
        if (urlMatches(pattern,url)) { this.mainFrame()._url = url; return; }
      } catch (e) {
        if (!/context|navigat|injected script/i.test(e.message) || this.isClosed()) throw e;
      }
      if (timeout > 0 && performance.now() - start >= timeout) throw Error('Timeout ' + timeout + 'ms exceeded waiting for URL ' + pattern);
      await this.waitForTimeout(15);
    }
  }
  async waitForLoadState(state = 'load', {timeout = this._navigationTimeout ?? this._timeout ?? 30000} = {}) {
    if (!['load','commit','domcontentloaded','networkidle'].includes(state))
      throw Error('state: expected one of (load|domcontentloaded|networkidle|commit)');
    const start = performance.now();
    const failure = new TimeoutError('Timeout ' + timeout + 'ms exceeded.');
    Error.captureStackTrace(failure, this.waitForLoadState);
    for (;;) {
      if (timeout > 0 && performance.now() - start >= timeout) throw failure;
      const ready = await this.evaluate(() => [document.readyState,location.href]).catch(e => {
        if (!/navigation|destroyed|context with id/.test(e.message)) throw e;
      });
      if (ready && (!this._opener || ready[1] !== 'about:blank' || !this._documentRequest?._initialPopup || !!this._documentRequest.failure())) {
        this.mainFrame()._url = ready[1];
        if (state === 'commit' || (state === 'domcontentloaded' && ready[0] !== 'loading') ||
            (state === 'load' && ready[0] === 'complete') || (state === 'networkidle' && this._networkIdle())) return;
      }
      await this.waitForTimeout(15);
    }
  }
  async waitForNavigation({url, timeout = this._navigationTimeout ?? this._timeout ?? 30000} = {}) {
    const start = performance.now();
    const before = this._navigations;
    const previous = this._documentRequest;
    for (;;) {
      // The round trip delivers pending events. It fails while the document is replaced.
      await this.urlAsync().catch(e => { if (this.isClosed()) throw e; });
      if (this._navigations !== before && this._loaded && (url === undefined || urlMatches(url,this.url())))
        return previous === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
      if (timeout > 0 && performance.now() - start >= timeout) throw Error('Timeout ' + timeout + 'ms exceeded waiting for navigation');
      await this.waitForTimeout(15);
    }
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
  async hover(selector) { await this.#request('hover', selector); }
  async focus(selector) { await this.#request('focus', selector); }
  async blur(selector) { await this.#request('blur', selector); }
  async check(selector) { await this.#request('check', selector); }
  async uncheck(selector) { await this.#request('uncheck', selector); }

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
  _document({url,frames}) {
    this._framesDirty = false;
    const all = [this.mainFrame()];
    all[0]._url = url;
    for (const {parent,index,name,url} of frames) {
      const prefix = all[parent]._prefix + 'iframe, frame >> nth=' + index + ' >> internal:control=enter-frame >> ';
      const frame = this._children?.find(f=>f._prefix === prefix && f._parent === all[parent] && f._name === name && f._url === url)
        ?? new Frame(this,prefix,all[parent],name,url);
      frame._path = [...all[parent]._path,index];
      all.push(frame);
    }
    this._children = all.slice(1);
    this._networkFrames.clear();
    for (const [id,path] of this._framePaths) {
      const frame = path.reduce((parent,i) => parent?.childFrames()[i],this.mainFrame());
      if (frame) this._networkFrames.set(id,frame);
    }
  }
  async _assert(options, selector = ':root') {
    await this.#request('expect', selector, JSON.stringify({isNot: false, ...options}));
  }
  async isHidden(selector) { return !await this.isVisible(selector); }
  setChecked(selector, value) { return value ? this.check(selector) : this.uncheck(selector); }

  close() {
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

class Frame extends Queries {
  _path = [];
  constructor(page, prefix = '', parent = null, name = '', url = 'about:blank') {
    super();
    this._frame = this;
    this._page = page;
    this._prefix = prefix;
    this._parent = parent;
    this._name = name;
    this._url = url;
  }
  page() { return this._page; }
  url() { return this._url; }
  name() { return this._name; }
  parentFrame() { return this._parent; }
  click(selector, options) {
    if (!this._parent) return this._page.click(selector, options);
    if (this.isDetached()) return Promise.reject(Error('Frame was detached'));
    return this._page._frameClick(selector, this._path);
  }
  hover(selector) { return this._page.hover(this._prefix + selector); }
  fill(selector, value, options) { return this._page.fill(this._prefix + selector, value, options); }
  $(selector, options) { return this._page.$(this._prefix + selector, options); }
  $$(selector) { return this._page.$$(this._prefix + selector); }
  $eval(selector, ...args) { return this._page.$eval(this._prefix + selector,...args); }
  $$eval(selector, ...args) { return this._page.$$eval(this._prefix + selector,...args); }
  addScriptTag(options) { return addTag(this,'script',options); }
  addStyleTag(options) { return addTag(this,'style',options); }
  async evaluateHandle(fn,arg) {
    if (arguments.length > 2) throw Error('Too many arguments');
    if (!this._parent) return this._page.evaluateHandle(fn,arg);
    if (this.isDetached()) throw Error('Frame was detached');
    return this._page.evaluateHandle(({path,source,expression,arg}) => {
      const target = path.reduce((w,i) => w.frames[i],window);
      return expression ? target.eval(source) : target.eval('(' + source + ')')(arg);
    }, {path:this._path,source:String(fn),expression:typeof fn === 'string',arg});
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
  async evaluate(fn, arg) {
    if (arguments.length > 2) throw Error('Too many arguments');
    if (!this._parent) return this._page.evaluate(fn, arg);
    if (this.isDetached()) throw Error('Frame was detached');
    return this._page._evaluateInFrame(this._path, fn, arg);
  }
  childFrames() { return this._page.frames().filter(f => f._parent === this); }
  isDetached() { return !this._page.frames().includes(this); }
  _query(selector, display, opts) {
    return new Locator(this, this._prefix + selector, display, opts);
  }
}
