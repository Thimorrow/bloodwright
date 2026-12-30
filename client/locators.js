import { waitForSelector } from './selector-wait.js';
import { installFrameSelectors } from './frame-selectors.js';
import { restrictToVisible } from './visible-selectors.js';
import { TimeoutError } from './errors.js';
import { isNoMatch } from './handles.js';
import { abortable, pause } from './abort.js';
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
  async register(name, script, {contentScript = false} = {}) {
    if (typeof name !== 'string' || !/^[\w-]+$/.test(name)) throw Error('Selector engine name may only contain [a-zA-Z0-9_] characters');
    if (reserved.has(name)) throw Error('"' + name + '" is a predefined selector engine');
    const {engines} = config();
    if (engines.has(name)) throw Error('"' + name + '" selector engine has been already registered');
    let source;
    if (typeof script === 'function') source = '(' + script + ')()';
    else if (typeof script === 'string') source = script;
    else if (script?.path) source = await (await import('node:fs/promises')).readFile(script.path, 'utf8');
    else source = script?.content;
    if (typeof source !== 'string') throw new TypeError('Expected selector engine source');
    // A bare object literal would otherwise be evaluated as a statement block.
    engines.set(name, {name, contentScript, source:'(' + source + '\n)'});
  },
};
export const customEngines = () => [...config().engines.values()];
export const testIdAttribute = () => config().testId;
const quoted = v => typeof v === 'string' ? "'" + v.replaceAll('\\', '\\\\').replaceAll("'", "\\'").replaceAll('\n', '\\n') + "'" : String(v);
const preview = (method, v, opts) => method + '(' + quoted(v) +
  (opts && Object.keys(opts).length ? ', { ' + Object.entries(opts).map(([k, v]) => k + ': ' + quoted(v)).join(', ') + ' }' : '') + ')';

export function textValue(value, exact, attribute = false) {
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
    if (!options) return;
    for (const [key, op] of [['hasText','has-text'],['hasNotText','has-not-text'],['has','has'],['hasNot','has-not']]) {
      const value = options[key];
      if (value === undefined) continue;
      const isText = key.endsWith('Text');
      if (!isText) this._check(value, key);
      this._selector += ' >> internal:' + op + '=' + (isText ? textValue(value, false) : JSON.stringify(value._selector));
    }
    if (options.visible !== undefined) {
      this._selector += ' >> visible=' + Boolean(options.visible);
      if (options.visible) this._display = join(this._display, 'visible()');
    }
  }
  _query(selector, display, opts) {
    return new Locator(this._frame, child(this._selector, selector), join(this._display, display), opts);
  }
  // Composition uses _selector. Everything that queries the page uses _target.
  get _target() {
    const selector = this._description ? this._selector + ' >> internal:describe=' + JSON.stringify(this._description) : this._selector;
    if (this._unfiltered || !this._page.context?.()._locateOnlyVisible) return selector;
    let depth = 0;
    for (let frame = this._frame._parent; frame; frame = frame._parent) depth++;
    return restrictToVisible(selector, depth);
  }
  page() { return this._page; }
  async normalize() {
    const {normalizeLocator} = await import('./normalize-locator.js');
    return normalizeLocator(this);
  }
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
  getAttribute(name, options) { return this._page.getAttribute(this._target, name, {...options, strict:true}); }
  textContent(options) { return this._page.textContent(this._target, {...options, strict:true}); }
  inputValue(options) { return this._page.inputValue(this._target, {...options, strict:true}); }
  first() { return this._query('nth=0', 'first()'); }
  last() { return this._query('nth=-1', 'last()'); }
  async all() { return Array.from({length:await this.count()}, (_,i) => this.nth(i)); }
  pressSequentially(text,options) { return this.type(text,options); }
  drop(payload, options) { return this._page._drop(this._target, payload, options); }
  async highlight({style} = {}) {
    if (style && typeof style === 'object')
      style = Object.entries(style).map(([name,value]) =>
        name.replace(/[A-Z]/g, c => '-' + c.toLowerCase()) + ':' + value).join(';');
    if (style !== undefined && typeof style !== 'string') throw TypeError('Expected CSS style');
    await this._page._highlight(this._frame, this._target.slice(this._frame._prefix.length), true, style);
    let disposed = false;
    const dispose = async () => {
      if (disposed) return;
      disposed = true;
      if (!this._page.isClosed()) await this.hideHighlight();
    };
    return {dispose, [Symbol.asyncDispose]:dispose};
  }
  hideHighlight() { return this._page._highlight(this._frame, this._target.slice(this._frame._prefix.length), false); }
  async dragTo(target, options) {
    if (!(target instanceof Locator)) throw new TypeError('Expected a target Locator');
    this._check(target);
    await this._page.dragAndDrop(this._target, target._target, {...options, strict:true});
  }
  click(options) {
    let selector = this._target;
    if (this._frame._protocolOnly) {
      // Closed shadow roots hide the owner from a DOM selector. A locator
      // created on a known Frame can follow its inspector identities.
      selector = this._frame._targetSelector(selector.slice(this._frame._prefix.length));
    }
    const invoke = async () => {
      if (options?.signal?.aborted)
        throw Object.assign(Error('locator.click: The operation was aborted', {cause:options.signal.reason}), {name:'AbortError'});
      try {
        await this._page.click(selector, {...options, strict:true});
      } catch (error) {
        // Preserve the selector diagnostics while hiding the native command prefix.
        const prefix = /^click: (?:Error: )?Ambiguous selector: (?=strict mode violation:)/;
        if (prefix.test(error.message))
          error.message = error.message.replace(prefix, 'locator.click: Error: ').split('\n    at ')[0];
        throw error;
      }
    };
    if (!this._page._apiStep) return invoke();
    const params = { locator: String(this) };
    if (options) {
      for (const key of ['button', 'clickCount', 'modifiers', 'position']) {
        if (options[key] !== undefined) params[key] = options[key];
      }
    }
    return this._page._apiStep('Click ' + this, params, invoke, 'locator.click');
  }
  dblclick(options) {
    const invoke = () => this._page.dblclick(this._target, {...options, strict:true});
    return this._page._apiStep ? this._page._apiStep('Double click ' + this, {locator:String(this)}, invoke, 'locator.dblclick') : invoke();
  }
  tap(options) { return this._page.tap(this._target, { ...options, strict: true }); }
  clear(options) {
    const invoke = () => this._page.fill(this._target, '', options);
    return this._page._apiStep ? this._page._apiStep('Clear ' + this, {locator:String(this)}, invoke, 'locator.clear') : invoke();
  }
  async isHidden() { return !await this.isVisible(); }
  async boundingBox(options) {
    const handle = await this._page.waitForSelector(this._target, {...options, strict:true, state:'attached'});
    try { return await handle.boundingBox(); }
    finally { await handle.dispose(); }
  }
  setChecked(value, options) { return value ? this.check(options) : this.uncheck(options); }
  async _evaluate(method, fn, arg, options) {
    const timeout = options?.timeout ?? this._page._timeout ?? this._page.context()._timeout ?? 30000;
    if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
    // Snapshot references live in the utility world. Adopt the matched node
    // before running the user's callback in the page world.
    if (/^aria-ref=(?:f\d+)?e\d+$/.test(this._target)) {
      const handle = await this.elementHandle(options);
      try {
        const evaluate = method === '_locatorEvaluateHandle' ? 'evaluateHandle' : 'evaluate';
        return await handle[evaluate](fn, arg, {exposeFunctions:options?.exposeFunctions});
      } finally { await handle.dispose(); }
    }
    // A native wait would hold the driver, and still run the callback after a cancellation.
    const end = timeout ? performance.now() + timeout : Infinity;
    for (;;) {
      try { return await this._page[method](this._target, fn, arg, {...options, timeout:0}); }
      catch (error) { if (!isNoMatch(error)) throw error; }
      const left = end - performance.now();
      if (left <= 0) throw new TimeoutError('Timeout ' + timeout + 'ms exceeded.\nCall log:\n  - waiting for ' + this);
      await pause(Math.min(left, 20));
    }
  }
  evaluate(fn, arg, options) {
    const invoke = () => this._evaluate('_locatorEvaluate', fn, arg, options);
    return this._page._apiStep ? this._page._apiStep('Evaluate ' + this, {locator:String(this)}, invoke, 'locator.evaluate') : invoke();
  }
  evaluateAll(fn, arg) { return this._page._locatorEvaluateAll(this._target, fn, arg); }
  evaluateHandle(fn, arg, options) { return this._evaluate('_locatorEvaluateHandle', fn, arg, options); }
  elementHandle(options) {
    return waitForSelector(this._page, this._page, this._target, {...options, strict:true, state:'attached'});
  }
  elementHandles() { return this._page._locatorElementHandles(this._target); }
  screenshot(options) { return this._page._locatorScreenshot(this._target, options); }
  contentFrame() { return new FrameLocator(this); }
  _expect(state, value = '') { return this._page._expect(this._target, state, value); }
  async _assert(options) {
    try {
      return await this._page._assert(options, this._target);
    } catch (error) {
      if (!error.message.includes('__blood_expect_') && /strict mode violation|matched elements in multiple frames/.test(error.message))
        error.message += '\nLocator: ' + this;
      throw error;
    }
  }
  async innerText(options) {
    try {
      return await this._page.innerText(this._target, options);
    } catch (error) {
      if (!/^innerText: (Error: )?waiting for /.test(error.message)) throw error;
      await this.waitFor({state:'attached', timeout:options?.timeout ?? this._page._timeout ?? this._page._context?._timeout ?? 30000});
      return this._page.innerText(this._target, options);
    }
  }
  waitForFunction(fn, arg, options) { return this._page._waitForFunction(this._target, fn, arg, options); }
  async waitFor(options) {
    const invoke = () => abortable(options?.signal,
      () => waitForSelector(this._page, this._page, this._target, {...options, strict:true}, this), this, 'locator.waitFor');
    if (!this._page._apiStep) return invoke();
    const params = { locator: String(this), ...(options?.state !== undefined && { state: options.state }) };
    return this._page._apiStep('Wait for selector ' + this, params, invoke, 'locator.waitFor');
  }
}

export function formatSelectOptions(values) {
  const list = Array.isArray(values) ? values : [values];
  return list.map(item => typeof item === 'string' ? { valueOrLabel: item } : item);
}

const locatorStepMeta = {
  fill: (self, [value]) => ({ title: 'Fill ' + JSON.stringify(String(value)) + ' ' + self, params: { locator: String(self), value: String(value) } }),
  press: (self, [key]) => ({ title: 'Press ' + JSON.stringify(String(key)) + ' ' + self, params: { locator: String(self), key: String(key) } }),
  type: (self, [text]) => ({ title: 'Type ' + JSON.stringify(String(text)) + ' ' + self, params: { locator: String(self), text: String(text) } }),
  selectOption: (self, [values]) => ({ title: 'Select option ' + self, params: { locator: String(self), options: formatSelectOptions(values) } }),
  dispatchEvent: (self, [type]) => ({ title: 'Dispatch ' + JSON.stringify(String(type)) + ' ' + self, params: { locator: String(self), type: String(type) } }),
  count: self => ({ title: 'Query count ' + self, params: { locator: String(self) } }),
  hover: self => ({ title: 'Hover ' + self, params: { locator: String(self) } }),
  check: self => ({ title: 'Check ' + self, params: { locator: String(self) } }),
  uncheck: self => ({ title: 'Uncheck ' + self, params: { locator: String(self) } }),
  ...Object.fromEntries(Object.entries({
    innerHTML:'Get HTML', isChecked:'Is checked', isEnabled:'Is enabled', isDisabled:'Is disabled', isEditable:'Is editable',
    isVisible:'Is visible', setInputFiles:'Set input files', scrollIntoViewIfNeeded:'Scroll into view', selectText:'Select text',
  }).map(([method, title]) => [method, self => ({ title: title + ' ' + self, params: { locator: String(self) } })])),
};

for (const method of [
  'innerHTML','isChecked','isEnabled','isDisabled','isEditable','allTextContents','allInnerTexts',
  'hover','check','uncheck','press','type','fill',
  'count','isVisible','expectText','selectOption','selectText','dispatchEvent',
  'scrollIntoViewIfNeeded','ariaSnapshot','ariaSnapshotJSON','setInputFiles',
]) {
  const meta = locatorStepMeta[method];
  Locator.prototype[method] = function(...args) {
    const invoke = () => this._page[method](this._target, ...args);
    if (!meta || !this._page._apiStep) return invoke();
    const { title, params } = meta(this, args);
    return this._page._apiStep(title, params, invoke, 'locator.' + method);
  };
}

// Methods with a body of their own. The test runner reports each as one step.
for (const [method, title] of Object.entries({
  boundingBox:'Bounding box', textContent:'Get text content', innerText:'Get inner text', inputValue:'Get input value',
  getAttribute:'Get attribute', tap:'Tap', focus:'Focus', blur:'Blur', screenshot:'Screenshot',
})) {
  const run = Locator.prototype[method];
  Locator.prototype[method] = function(...args) {
    if (!this._page._apiStep) return run.apply(this, args);
    const label = method === 'getAttribute' ? title + ' ' + JSON.stringify(String(args[0])) : title;
    return this._page._apiStep(label + ' ' + this, {locator:String(this)}, () => run.apply(this, args), 'locator.' + method);
  };
}

for (const method of ['focus','blur']) {
  Locator.prototype[method] = async function(...args) {
    await this._page[method](this._target, ...args);
    // Let synchronous listeners call exposed bindings before returning.
    await this._page._bindingDispatch;
  };
}

installFrameSelectors(Locator);

// These combine several commands or retry in the client, also across frames.
for (const [method, index] of Object.entries({
  _evaluate:3, boundingBox:0, elementHandle:0, getAttribute:1, innerText:0, inputValue:0, textContent:0,
  fill:1, clear:0, selectOption:1, selectText:0, dispatchEvent:2, press:1, type:1, pressSequentially:1,
  innerHTML:0, isChecked:0, isEnabled:0, isDisabled:0, isEditable:0, focus:0, blur:0, setInputFiles:1,
  hover:0, check:0, uncheck:0, tap:0, dblclick:0, setChecked:1, scrollIntoViewIfNeeded:0,
  ariaSnapshot:0, ariaSnapshotJSON:0, dragTo:1, drop:1,
})) {
  const run = Locator.prototype[method];
  Locator.prototype[method] = function(...args) {
    const signal = args[index]?.signal;
    return signal ? abortable(signal, () => run.apply(this, args), this,
      method === '_evaluate' ? undefined : 'locator.' + method) : run.apply(this, args);
  };
}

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
