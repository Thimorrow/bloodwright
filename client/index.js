import { readFile } from 'node:fs/promises';
import { rule } from './routes.js';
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
    this._driver = new Driver(options, () => {
      this.#closed = true;
      for (const context of this._contexts)
        context._didClose();
    });
  }

  contexts() { return [...this._contexts]; }
  isClosed() { return this.#closed; }
  isConnected() { return !this.#closed; }

  async #createContext(owned) {
    const id = await this._driver.send('newContext');
    const context = new BrowserContext(this, id, owned);
    this._contexts.add(context);
    return context;
  }

  newContext() {
    return this._driver.run(() => this.#createContext(false));
  }

  newPage() {
    return this._driver.run(async () => {
      const context = await this.#createContext(true);
      try {
        return await context._createPage();
      } catch (error) {
        await context._close().catch(() => {});
        throw error;
      }
    });
  }

  close() {
    return this._driver.close();
  }
}

class BrowserContext {
  _pages = new Set();

  constructor(browser, id, owned) {
    this._browser = browser;
    this._driver = browser._driver;
    this._id = id;
    this._owned = owned;
  }

  browser() { return this._browser; }
  pages() { return [...this._pages]; }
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
    const page = new Page(this, id);
    this._pages.add(page);
    return page;
  }

  close() {
    return this._driver.run(() => this._close());
  }

  async _close() {
    if (this.isClosed())
      return;
    await this._driver.send('closeContext', { context: this._id });
    this._didClose();
  }

  _didClose() {
    for (const page of this._pages) this._driver.routes.delete(page._id);
    this._pages.clear();
    this._browser._contexts.delete(this);
  }
}

class Page {
  constructor(context, id) {
    this._context = context;
    this._driver = context._driver;
    this._id = id;
  }

  context() { return this._context; }
  isClosed() { return !this._context._pages.has(this); }

  #send(method, selector, value) {
    if (this.isClosed())
      throw new Error('Page is closed');
    return this._driver.send(method, { context: this._context._id, page: this._id, selector, value });
  }

  #request(method, selector, value) {
    return this._driver.run(() => this.#send(method, selector, value));
  }

  #updateRoutes(change) {
    return this._driver.run(async () => {
      const routes = change(this._driver.routes.get(this._id) || []);
      await this.#send('setRoutes', '', JSON.stringify(routes.map(r => r.pattern)));
      this._driver.routes.set(this._id, routes);
    });
  }
  route(pattern, handler) { return this.#updateRoutes(rules => [...rules, rule(pattern, handler)]); }
  unroute(pattern, handler) {
    return this.#updateRoutes(rules => rules.filter(r => r.pattern !== pattern || (handler && r.handler !== handler)));
  }
  unrouteAll() { return this.#updateRoutes(() => []); }

  async snapshot() { return JSON.parse(await this.#request("snapshot")); }
  goto(url) { return this.#request('goto', '', url); }
  async setContent(html) { await this.#request('setContent', '', html); }
  title() { return this.#request('title'); }
  urlAsync() { return this.#request('url'); }
  content() { return this.#request('content'); }
  async press(selector, key) { await this.#request("press", selector, key); }
  async dblclick(selector) { await this.#request('dblclick', selector); }
  async click(selector) { await this.#request('click', selector); }
  async fill(selector, value) { await this.#request('fill', selector, value); }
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

  async _evaluateNodes(method, selector, fn, arg) {
    if (typeof fn !== 'function') throw new TypeError('Expected function');
    const result = await this.#request(method, selector, `node => (${fn})(node,${JSON.stringify(arg) ?? 'undefined'})`);
    return result === '' ? undefined : JSON.parse(result);
  }
  $eval(selector, fn, arg) { return this._evaluateNodes('evalOnSelector', selector, fn, arg); }
  $$eval(selector, fn, arg) { return this._evaluateNodes('evalOnSelectorAll', selector, fn, arg); }
  async evaluate(expression, arg) {
    if (typeof expression !== 'function' && typeof expression !== 'string')
      throw new TypeError('Expected function or expression');
    const source = typeof expression === 'string' ? expression : `(${expression})(${JSON.stringify(arg) ?? 'undefined'})`;
    const result = await this.#request('evaluate', '', source);
    return result === '' ? undefined : JSON.parse(result);
  }

  screenshot({ path }) {
    return this._driver.run(async () => {
      await this.#send('screenshot', '', path);
      return readFile(path);
    });
  }

  locator(css) {
    if (css.includes(' >> ') && !css.startsWith('blood:') && !/["']/.test(css))
      return new Locator(this, 'blood:' + JSON.stringify(css.split(' >> ').map(value => ({kind:'css',value}))));
    return new Locator(this, css);
  }
  _step(step) { return this.locator('blood:' + JSON.stringify([step])); }
  async isHidden(selector) { return !await this.isVisible(selector); }
  setChecked(selector, value) { return value ? this.check(selector) : this.uncheck(selector); }

  getByTestId(id) {
    const escaped = id.replace(/[\x00-\x1f\x7f"\\]/g, char => `\\${char.charCodeAt(0).toString(16)} `);
    return this.locator(`[data-testid="${escaped}"]`);
  }

  close() {
    return this._driver.run(async () => {
      if (this.isClosed())
        return;
      if (this._context._owned)
        return this._context._close();
      await this.#send('closePage');
      this._driver.routes.delete(this._id);
      this._context._pages.delete(this);
    });
  }
}

class Locator {
  constructor(page, selector) {
    this._page = page;
    this._selector = selector;
  }

  innerHTML() { return this._page.innerHTML(this._selector); }
  innerText() { return this._page.innerText(this._selector); }
  isChecked() { return this._page.isChecked(this._selector); }
  isEnabled() { return this._page.isEnabled(this._selector); }
  isDisabled() { return this._page.isDisabled(this._selector); }
  isEditable() { return this._page.isEditable(this._selector); }
  allTextContents() { return this._page.allTextContents(this._selector); }
  allInnerTexts() { return this._page.allInnerTexts(this._selector); }
  getAttribute(name) { return this._page.getAttribute(this._selector, name); }
  boundingBox() { return this._page.boundingBox(this._selector); }
  hover() { return this._page.hover(this._selector); }
  focus() { return this._page.focus(this._selector); }
  blur() { return this._page.blur(this._selector); }
  check() { return this._page.check(this._selector); }
  uncheck() { return this._page.uncheck(this._selector); }

  clear() { return this.fill(''); }
  async isHidden() { return !await this.isVisible(); }
  setChecked(value) { return value ? this.check() : this.uncheck(); }
  page() { return this._page; }
  nth(value) {
    if (!Number.isInteger(value)) throw new TypeError('Expected integer index');
    return this._step({kind:'nth',value});
  }
  first() { return this.nth(0); }
  last() { return this.nth(-1); }
  async all() { return Array.from({length:await this.count()}, (_,i) => this.nth(i)); }
  filter({hasText}) { return this._step({kind:'filter',value:hasText}); }
  locator(value) { return this._step({kind:'css',value}); }
  getByTestId(value) { return this._step({kind:'data-testid',value,exact:true}); }
  _step(step) {
    const steps = this._selector.startsWith('blood:') ? JSON.parse(this._selector.slice(6)) : [{kind:'css',value:this._selector}];
    return new Locator(this._page, 'blood:' + JSON.stringify([...steps,step]));
  }
  press(key) { return this._page.press(this._selector, key); }
  dblclick() { return this._page.dblclick(this._selector); }
  evaluate(fn, arg) { return this._page.$eval(this._selector, fn, arg); }
  evaluateAll(fn, arg) { return this._page.$$eval(this._selector, fn, arg); }
  click() { return this._page.click(this._selector); }
  fill(value) { return this._page.fill(this._selector, value); }
  textContent() { return this._page.textContent(this._selector); }
  inputValue() { return this._page.inputValue(this._selector); }
  count() { return this._page.count(this._selector); }
  isVisible() { return this._page.isVisible(this._selector); }
  _expect(state, value = '') { return this._page._expect(this._selector, state, value); }
  expectText(value) { return this._page.expectText(this._selector, value); }
}


// Use the same locator grammar for Page and nested Locator instances.
for (const type of [Page, Locator]) {
  for (const [method, kind] of Object.entries({
    getByLabel: 'label', getByRole: 'role', getByText: 'text', getByAltText: 'alt',
    getByTitle: 'title', getByPlaceholder: 'placeholder',
  })) {
    type.prototype[method] = function(value, { exact = false, name, includeHidden = false } = {}) {
      if (typeof value !== 'string' || (name !== undefined && typeof name !== 'string'))
        throw new TypeError('Only literal locator strings are supported');
      return this._step({kind, value, exact, name, includeHidden});
    };
  }
}
