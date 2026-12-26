import { waitForSelector } from './selector-wait.js';
import { installFrameSelectors } from './frame-selectors.js';
import { TimeoutError } from './errors.js';
import { inspect } from 'node:util';

// Selector expressions are data. Only explicitly registered engines provide code.
import { AsyncLocalStorage } from 'node:async_hooks';
const reserved = new Set(['css', 'xpath', '_react', '_vue', 'text', 'id', 'data-testid',
  'data-test-id', 'data-test', 'nth', 'visible', 'role', 'aria-ref', 'aria-template', 'zs']);
const defaults = {testId:'data-testid', engines:new Map()};
const scopes = new AsyncLocalStorage();
const config = () => scopes.getStore() ?? defaults;
export function withSelectorScope(run) {
  return scopes.run({...defaults, engines:new Map(defaults.engines)}, run);
}
export const selectors = {
  setTestIdAttribute(name) {
    if (typeof name !== 'string' || name.split(',').some(n => !/^[\w.:-]+$/.test(n)))
      throw new TypeError('Expected test id attribute names');
    config().testId = name;
  },
  async register(name, script) {
    if (typeof name !== 'string' || !/^[\w-]+$/.test(name)) throw Error('Selector engine name may only contain [a-zA-Z0-9_] characters');
    if (reserved.has(name)) throw Error('"' + name + '" is a predefined selector engine');
    const {engines} = config();
    if (engines.has(name)) throw Error('Selector engine "' + name + '" has been already registered');
    let source;
    if (typeof script === 'function') source = '(' + script + ')()';
    else if (typeof script === 'string') source = script;
    else if (script?.path) source = await (await import('node:fs/promises')).readFile(script.path, 'utf8');
    else source = script?.content;
    if (typeof source !== 'string') throw new TypeError('Expected selector engine source');
    // A bare object literal would otherwise be evaluated as a statement block.
    engines.set(name, {name, source:'(' + source + '\n)'});
  },
};
export const customEngines = () => [...config().engines.values()];
export const testIdAttribute = () => config().testId;
const quoted = v => typeof v === 'string' ? "'" + v.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n') + "'" : String(v);
const preview = (method, v, opts) => method + '(' + quoted(v) +
  (opts && Object.keys(opts).length ? ', { ' + Object.entries(opts).map(([k, v]) => k + ': ' + quoted(v)).join(', ') + ' }' : '') + ')';

function textValue(value, exact, attribute = false) {
  if (value instanceof RegExp) {
    if (value.unicode || value.unicodeSets) return String(value);
    return String(value).replace(/(^|[^\\])(\\\\)*(["'\x60])/g, '$1$2\\$3').replaceAll('>>', '\\>\\>');
  }
  if (typeof value !== 'string') throw new TypeError('Expected string or RegExp');
  const body = attribute ? '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"' : JSON.stringify(value);
  return body + (exact ? 's' : 'i');
}

const child = (a, b) => a ? a + ' >> ' + b : b;
const join = (a, b) => a ? a + '.' + b : b;

export class Queries {
  locator(selector, options) {
    if (selector instanceof Locator) {
      this._check(selector);
      return this._query('internal:chain=' + JSON.stringify(selector._selector), 'locator(' + selector + ')', options);
    }
    if (typeof selector !== 'string') throw TypeError('Expected selector string or Locator');
    return this._query(selector, preview('locator', selector), options);
  }
  _check(inner, name) {
    if (inner?._frame !== (this._frame || this.mainFrame()))
      throw Error(name ? 'Inner "' + name + '" locator must belong to the same frame.' : 'Locators must belong to the same frame.');
  }
  getByText(value, options) {
    return this._query('internal:text=' + textValue(value, options?.exact), preview('getByText', value, options));
  }
  getByLabel(value, options) {
    return this._query('internal:label=' + textValue(value, options?.exact), preview('getByLabel', value, options));
  }
  getByRole(role, options) {
    if (!/^[\w-]+$/.test(role)) throw new TypeError('Invalid ARIA role');
    let query = 'internal:role=' + role;
    for (const key of ['checked','disabled','selected','expanded','includeHidden','level','name','description','pressed']) {
      const value = options?.[key];
      if (value === undefined) continue;
      const name = key === 'includeHidden' ? 'include-hidden' : key;
      const text = key === 'name' || key === 'description';
      if (!text && typeof value !== 'boolean' && value !== 'mixed' && !Number.isInteger(value))
        throw new TypeError('Invalid role option ' + key);
      query += '[' + name + '=' + (text ? textValue(value, options?.exact, true) : String(value)) + ']';
    }
    return this._query(query, preview('getByRole', role, options));
  }
  getByTestId(value) {
    const {testId} = config();
    const name = testId.includes(',') ? JSON.stringify(testId) : testId;
    let selector = 'internal:testid=[' + name + '=' + textValue(value, true, true) + ']';
    // CSS hex escapes keep control characters literal in the legacy wire format.
    if (testId === 'data-testid' && typeof value === 'string' && /[\x00-\x1f\x7f]/.test(value)) {
      const escaped = value.replace(/[\x00-\x1f\x7f"\\]/g, c => '\\' + c.charCodeAt(0).toString(16) + ' ');
      selector = '[data-testid="' + escaped + '"]';
    }
    return this._query(selector, preview('getByTestId', value));
  }
  frameLocator(selector) {
    if (selector === undefined) {
      // Frame._query adds the path from the main frame. Start the recursive
      // search only after following that path.
      const control = this._prefix ? 'frame-subtree' : 'any-frame';
      return new FrameLocator(this._query('internal:control=' + control, 'frameLocator()'), true);
    }
    return this.locator(selector).contentFrame();
  }
}
for (const [method, key] of Object.entries({getByAltText:'alt', getByTitle:'title', getByPlaceholder:'placeholder'})) {
  Queries.prototype[method] = function(value, options) {
    return this._query('internal:attr=[' + key + '=' + textValue(value, options?.exact, true) + ']', preview(method, value, options));
  };
}

export class Locator extends Queries {
  constructor(frame, selector, display, options) {
    super();
    this._frame = frame;
    this._page = frame.page();
    this._selector = selector;
    this._display = display;
    this._description = null;
    if (/^aria-ref=(?:f\d+)?e\d+$/.test(selector))
      this.normalize = () => this._page._normalizeAriaSnapshotRef(selector);
    if (!options) return;
    for (const [key, op] of [['hasText','has-text'],['hasNotText','has-not-text'],['has','has'],['hasNot','has-not']]) {
      const value = options[key];
      if (value === undefined) continue;
      const isText = key.endsWith('Text');
      if (!isText) this._check(value, key);
      this._selector += ' >> internal:' + op + '=' + (isText ? textValue(value, false) : JSON.stringify(value._selector));
    }
    if (options.visible !== undefined) this._selector += ' >> visible=' + Boolean(options.visible);
  }
  _query(selector, display, opts) {
    return new Locator(this._frame, child(this._selector, selector), join(this._display, display), opts);
  }
  page() { return this._page; }
  toString() { return this._description || this._display; }
  [inspect.custom]() { return this.toString(); }
  describe(name) {
    if (name != null && typeof name !== 'string') throw TypeError('Expected a description');
    const copy = new Locator(this._frame, this._selector, this._display);
    copy._description = name || null;
    return copy;
  }
  description() { return this._description; }
  filter(options) { return new Locator(this._frame, this._selector, this._display, options); }
  visible() { return this.filter({visible:true}); }
  _composite(op, other) {
    this._check(other);
    return this._query('internal:' + op + '=' + JSON.stringify(other._selector), op + '(' + other + ')');
  }
  and(other) { return this._composite('and', other); }
  or(other) { return this._composite('or', other); }
  within(other) { return other.locator(this); }
  nth(index) {
    if (!Number.isSafeInteger(index)) throw new TypeError('Expected integer index');
    return this._query('nth=' + index, 'nth(' + index + ')');
  }
  getAttribute(name, options) { return this._page.getAttribute(this._selector, name, {...options, strict:true}); }
  textContent(options) { return this._page.textContent(this._selector, {...options, strict:true}); }
  inputValue(options) { return this._page.inputValue(this._selector, {...options, strict:true}); }
  first() { return this._query('nth=0', 'first()'); }
  last() { return this._query('nth=-1', 'last()'); }
  async all() { return Array.from({length:await this.count()}, (_,i) => this.nth(i)); }
  pressSequentially(text,options) { return this.type(text,options); }
  drop(payload, options) { return this._page._drop(this._selector, payload, options); }
  async highlight({style} = {}) {
    if (style && typeof style === 'object')
      style = Object.entries(style).map(([name,value]) =>
        name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()) + ':' + value).join(';');
    if (style !== undefined && typeof style !== 'string') throw TypeError('Expected CSS style');
    await this._page._highlight(this._frame, this._selector.slice(this._frame._prefix.length), true, style);
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      if (!this._page.isClosed()) await this.hideHighlight();
    };
    return {dispose, [Symbol.asyncDispose]:dispose};
  }
  hideHighlight() { return this._page._highlight(this._frame, this._selector.slice(this._frame._prefix.length), false); }
  async dragTo(target, options) {
    if (!(target instanceof Locator)) throw new TypeError('Expected a target Locator');
    this._check(target);
    await this._page.dragAndDrop(this._selector, target._selector, {...options, strict:true});
  }
  click(options) {
    let selector = this._selector;
    if (this._frame._protocolOnly) {
      // Closed shadow roots hide the owner from a DOM selector. A locator
      // created on a known Frame can follow its inspector identities.
      selector = this._frame._targetSelector(selector.slice(this._frame._prefix.length));
    }
    return this._page.click(selector, {...options, strict:true});
  }
  dblclick(options) { return this._page.dblclick(this._selector, {...options, strict:true}); }
  tap(options) { return this._page.tap(this._selector, { ...options, strict: true }); }
  clear(options) { return this.fill('', options); }
  async isHidden() { return !await this.isVisible(); }
  async boundingBox(options) {
    const handle = await this._page.waitForSelector(this._selector, {...options, strict:true, state:'attached'});
    try { return await handle.boundingBox(); }
    finally { await handle.dispose(); }
  }
  setChecked(value, options) { return value ? this.check(options) : this.uncheck(options); }
  async _evaluate(method, fn, arg, options) {
    const timeout = options?.timeout ?? this._page._timeout ?? this._page.context()._timeout ?? 3000;
    try {
      return await this._page[method](this._selector, fn, arg, {...options,timeout});
    } catch (error) {
      if (error.message !== 'Locator ' + this._selector + ' matched no elements after ' + timeout + ' ms') throw error;
      throw new TimeoutError('Timeout ' + timeout + 'ms exceeded.\nCall log:\n  - waiting for ' + this);
    }
  }
  evaluate(fn, arg, options) { return this._evaluate('_locatorEvaluate', fn, arg, options); }
  evaluateAll(fn, arg) { return this._page._locatorEvaluateAll(this._selector, fn, arg); }
  evaluateHandle(fn, arg, options) { return this._evaluate('_locatorEvaluateHandle', fn, arg, options); }
  elementHandle(options) { return this._page._locatorElementHandle(this._selector, options); }
  elementHandles() { return this._page._locatorElementHandles(this._selector); }
  screenshot(options) { return this._page._locatorScreenshot(this._selector, options); }
  contentFrame() { return new FrameLocator(this); }
  _expect(state, value = '') { return this._page._expect(this._selector, state, value); }
  async _assert(options) {
    try {
      return await this._page._assert(options, this._selector);
    } catch (error) {
      if (!error.message.includes('__blood_expect_') && /strict mode violation|matched elements in multiple frames/.test(error.message))
        error.message += '\nLocator: ' + this;
      throw error;
    }
  }
  async innerText(options) {
    try {
      return await this._page.innerText(this._selector, options);
    } catch (error) {
      if (!this._selector.includes('internal:control=') || !/^innerText: (Error: )?waiting for /.test(error.message)) throw error;
      await this.waitFor({state:'attached', timeout:options?.timeout ?? this._page._timeout ?? 3000});
      return this._page.innerText(this._selector, options);
    }
  }
  waitForFunction(fn, arg, options) { return this._page._waitForFunction(this._selector, fn, arg, options); }
  async waitFor(options) {
    await waitForSelector(this._page, this._page, this._selector, {...options, strict:true}, this);
  }
}

for (const method of [
  'innerHTML','isChecked','isEnabled','isDisabled','isEditable','allTextContents','allInnerTexts',
  'hover','check','uncheck','press','type','fill',
  'count','isVisible','expectText','selectOption','selectText','dispatchEvent',
  'scrollIntoViewIfNeeded','ariaSnapshot','ariaSnapshotJSON','setInputFiles',
]) {
  Locator.prototype[method] = function(...args) { return this._page[method](this._selector, ...args); };
}

for (const method of ['focus','blur']) {
  Locator.prototype[method] = async function(...args) {
    await this._page[method](this._selector, ...args);
    // Let synchronous listeners call exposed bindings before returning.
    await this._page._bindingDispatch;
  };
}

installFrameSelectors(Locator);

export class FrameLocator extends Queries {
  constructor(locator, any = false) {
    super();
    this._locator = locator;
    this._frame = locator._frame;
    this._any = any;
  }
  _query(selector, display, options) {
    const frame = this._locator;
    const prefix = this._any ? frame._selector : child(frame._selector, 'internal:control=enter-frame');
    return new Locator(this._frame, child(prefix, selector), join(this.toString(), display), options);
  }
  toString() { return this._any ? 'frameLocator()' : this._locator + '.contentFrame()'; }
  owner() { return this._locator; }
  nth(index) {
    if (this._any) throw Error('Selecting the nth frame is not allowed on frameLocator().');
    return this._locator.nth(index).contentFrame();
  }
  first() { return this.nth(0); }
  last() { return this.nth(-1); }
}
