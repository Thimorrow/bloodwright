import { randomUUID } from 'node:crypto';
import { actionCode, findLanguage, generateSource, languages } from './codegen.js';
import { formatLocator, parseLocator } from './locators.js';
import { installRecorder } from './injected.js';
import { installApp, html as appHTML } from './app.js';
import { runWithInternal } from '../debugger.js';
import { testIdAttribute } from '../locators.js';

const BINDING = '__blood_recorder__';
const CLOSED = 'Target page, context or browser has been closed';
const NAVIGATION_WINDOW = 500; // A later navigation was not caused by the action.
const SIGNAL_WINDOW = 5000;
const gestures = new Set(['click','press','fill','select','check','uncheck','setInputFiles']);
const pickModes = new Set(['inspecting','assertingVisibility','assertingText','assertingValue','assertingSnapshot']);
const modes = new Set(['none','standby','recording',...pickModes]);
const underTest = () => process.env.BLOOD_UPSTREAM_REFERENCE === '1';

// Pages can call the binding themselves. Accept known actions with plain data only.
const text = v => typeof v === 'string' && v.length <= 1 << 20;
const texts = v => Array.isArray(v) && v.length <= 10000 && v.every(text);
const count = v => Number.isSafeInteger(v) && v >= 0;
const fields = {
  click: {button:v => ['left','middle','right'].includes(v), modifiers:v => count(v) && v < 16, clickCount:v => count(v) && v > 0,
    position:v => v === undefined || (Number.isSafeInteger(v?.x) && Number.isSafeInteger(v?.y))},
  hover: {}, check: {}, uncheck: {}, assertVisible: {},
  fill: {text}, press: {key:text}, select: {options:texts}, setInputFiles: {files:texts},
  assertText: {text}, assertValue: {value:text}, assertChecked: {checked:v => typeof v === 'boolean'}, assertSnapshot: {ariaSnapshot:text},
};
function checkedAction(input) {
  const spec = Object.hasOwn(fields, input?.name) && fields[input.name];
  if (!spec || !text(input.selector) || !input.selector) return;
  const action = {name:input.name, selector:input.selector};
  for (const [key, valid] of Object.entries(spec)) {
    if (!valid(input[key])) return;
    if (input[key] !== undefined) action[key] = key === 'position' ? {x:input[key].x, y:input[key].y} : input[key];
  }
  return action;
}

export const inspectorsForTest = new Map();
const domSources = new WeakMap();
const command = (context, method, value) => context._driver.run(() => context._driver.send(method, {value}));
function domSource(context) {
  const driver = context._driver;
  if (!domSources.has(driver)) domSources.set(driver, command(context, 'recorder.source'));
  return domSources.get(driver);
}

// One per context. The in-page script stays installed until the last user stops.
export class Recorder {
  #context;
  #installed;
  #owner;
  #state = {mode:'none', ui:false};
  #revision = 0;
  #pages = new Map();
  #entries = [];
  #aliases = {page:0, dialog:0, download:0};
  #pick;
  #paused = new Set();
  #options = {};
  #language = 'playwright-test';
  #log;
  #app;
  #unsubDebugger;
  #resumeRequested = false;
  // Clients of a shared browser can record the same page independently.
  #scope = '';

  constructor(context) {
    this.#context = context;
    if (context._browser?._shared) this.#scope = randomUUID().replaceAll('-', '');
    context.on('close', () => { this.#cancelPick(CLOSED); this.stop({keepAppRef:true}).catch(() => {}); });
  }

  isShowing() {
    return this.#owner === 'app';
  }

  static for(context) {
    context._recorder ??= new Recorder(context);
    return context._recorder;
  }

  // Recording through callbacks, without a visible recorder.
  async startRecording(options = {}, log = {}) {
    if (this.#owner === 'app') throw Error('Recorder is shown, close it before starting a recording.');
    if (this.#owner) throw Error('Recording is already in progress.');
    this.#owner = 'api';
    // Pages which are already open are not actions of this recording.
    this.#begin(options);
    this.#log = log;
    try { await this.#install({mode:'recording', api:true, ui:false}); }
    catch (error) { await this.stop(); throw error; }
  }
  async stopRecording() {
    if (this.#owner === 'api') await this.stop();
  }
  // Recording with the in-page toolbar. The inspector window is optional.
  async show(options = {}) {
    if (this.#owner === 'api') throw Error('Recording is in progress, stop it before showing the recorder.');
    if (this.#owner) return;
    this.#owner = 'app';
    this.#begin(options);
    try {
      if (options.window !== false) await this.#openApp();
      await this.#install({mode:options.mode ?? 'recording', ui:true, api:false, autoAssert:!!options.generateAutoExpect, continuousPick:!!options.onInspect});
    } catch (error) { await this.stop(); throw error; }
    this.#changed();
  }
  async pause(page, options = {}, location = undefined) {
    if (!this.#owner) {
      this.#owner = 'app';
      this.#begin({});
      this.#state = {mode:'none', ui:true};
    }
    this.#resumeRequested = false;
    const dbg = this.#context.debugger;
    if (dbg) {
      dbg._setUiActive(true);
      this.#ensureDebuggerSubscription(dbg);
    }
    try {
      await this.#install({paused:true});
      await this.#openApp();
    } catch (error) {
      if (!page.isClosed()) throw error;
      return;
    }
    if (this.#resumeRequested) {
      this.#resumeRequested = false;
      return;
    }
    if (dbg) {
      if (!dbg.isPaused()) await dbg.requestPause();
      this.#pushDebuggerState(dbg);
      await dbg._runCall({
        method: 'pause',
        title: 'Pause',
        location,
        isPauseCall: true,
        isPausable: true,
        isAutoWaiting: false,
      }, () => {});
      return;
    }
    const resumed = Promise.withResolvers();
    this.#paused.add(resumed);
    this.#changed();
    await resumed.promise;
  }
  #ensureDebuggerSubscription(dbg) {
    if (this.#unsubDebugger) return;
    this.#unsubDebugger = dbg._addInspectorListener(event => {
      if (!this.#owner) return;
      if (event.type === 'paused') {
        const snap = dbg._snapshotState();
        this.#state.paused = true;
        this.#state.actionPoint = snap.actionPoint || undefined;
        this.#state.highlight = snap.highlightSelector || undefined;
        this.#apply().catch(() => {});
        this.#pushDebuggerState(dbg, snap);
      } else if (event.type === 'resumed') {
        const snap = dbg._snapshotState();
        this.#state.paused = snap.paused;
        this.#state.actionPoint = undefined;
        this.#state.highlight = undefined;
        this.#apply().catch(() => {});
        this.#pushDebuggerState(dbg, snap);
      } else if (event.type === 'calls') {
        this.#pushDebuggerState(dbg);
      }
    });
  }
  #pushDebuggerState(dbg, snapshot) {
    const snap = snapshot ?? dbg._snapshotState();
    this.#push({
      paused: snap.paused || this.#paused.size > 0,
      pausedLocation: snap.pausedLocation,
      sourceFiles: snap.files,
      calls: snap.calls,
    });
  }
  pickLocator(page) {
    this.#cancelPick('Locator picking was cancelled');
    const pick = this.#pick = {page, ...Promise.withResolvers(), mode:this.#state.mode};
    const closed = () => { if (this.#pick === pick) this.#cancelPick(CLOSED); };
    page.on('close', closed);
    this.#install({mode:'inspecting'}).catch(error => {
      if (this.#pick === pick) this.#cancelPick(page._closing || page.isClosed() ? CLOSED : error.message);
    });
    return pick.promise.finally(() => page.off('close', closed));
  }
  async cancelPickLocator(page) {
    if (this.#pick?.page !== page) return;
    this.#cancelPick('Locator picking was cancelled');
    await this.#apply();
  }

  async stop({keepAppRef = false} = {}) {
    this.#owner = undefined;
    this.#log = undefined;
    this.#entries = [];
    this.#unsubDebugger?.();
    this.#unsubDebugger = undefined;
    this.#context.debugger?._setUiActive(false);
    this.#context.debugger?._forceResume();
    this.#resume();
    this.#state = {mode:'none', ui:false};
    const app = this.#app;
    this.#app = undefined;
    if (!keepAppRef) this.#context.recorderAppForTest = undefined;
    const installed = this.#installed;
    this.#installed = undefined;
    if (installed) {
      const {removals, unlisten} = await installed.catch(() => ({removals:[], unlisten() {}}));
      unlisten();
      if (!this.#context.isClosed()) {
        await this.#apply();
        for (const removal of removals) await removal.dispose().catch(() => {});
      }
    }
    await app?.browser.close().catch(() => {});
  }

  #begin(options) {
    this.#options = options;
    const defaultLang = (underTest() && process.env.TEST_INSPECTOR_LANGUAGE) || 'playwright-test';
    this.#language = findLanguage(options.language ?? defaultLang).id;
    this.#entries = [];
    this.#pages = new Map();
    this.#aliases = {page:0, dialog:0, download:0};
    for (const page of this.#context.pages()) this.#track(page);
  }
  #cancelPick(message) {
    const pick = this.#pick;
    this.#pick = undefined;
    if (!pick) return;
    this.#state.mode = pick.mode;
    pick.reject(Error(message));
  }
  #resume() {
    const dbg = this.#context.debugger;
    if (dbg?.isPaused()) {
      dbg.resume().catch(() => {});
    }
    for (const item of this.#paused) item.resolve();
    this.#paused.clear();
    this.#state.paused = false;
    this.#state.actionPoint = undefined;
  }

  async #install(state) {
    Object.assign(this.#state, state);
    this.#installed ??= this.#inject();
    await this.#installed;
    await this.#apply();
  }
  async #inject() {
    return runWithInternal(true, async () => {
      const context = this.#context;
      const removals = [await context.exposeBinding(BINDING + this.#scope, (source, message) => this.#receive(source, message))];
      const options = {binding:BINDING + this.#scope, key:'blood.recorder' + this.#scope, testId:this.#testId, browserName:context._driver.engine, underTest:underTest()};
      const source = '(() => { const module = {};\n' + await domSource(context) + '\n;(' + installRecorder + ')(module.exports.InjectedScript(), ' + JSON.stringify(options) + '); })()';
      removals.push(await context.addInitScript({content:source}));
      for (const page of context.pages())
        for (const frame of page.frames()) await frame.evaluate(source).catch(error => { if (frame === page.mainFrame() && !page.isClosed()) throw error; });

      const listeners = {
        page: page => { if (this.#owner) this.#track(page); this.#changed(); },
        framenavigated: frame => { if (frame === frame.page().mainFrame()) this.#navigated(frame.page(), frame.url()); },
        pageclose: page => this.#closed(page),
        download: download => this.#signal(download.page(), 'download'),
      };
      for (const [name, listener] of Object.entries(listeners)) context.on(name, listener);
      context._onDialogOpened = page => this.#signal(page, 'dialog');
      return {removals, unlisten:() => {
        for (const [name, listener] of Object.entries(listeners)) context.off(name, listener);
        context._onDialogOpened = undefined;
      }};
    });
  }
  get #testId() { return this.#options.testIdAttributeName ?? testIdAttribute(); }
  #pageState() { return {...this.#state, revision:this.#revision, testId:this.#testId, language:findLanguage(this.#language).locator}; }
  #apply() {
    this.#revision++;
    return this.#publish();
  }
  async #publish() {
    const state = this.#pageState();
    await runWithInternal(true, () => Promise.all(this.#context.pages().map(page => page.evaluate(({state, name}) => {
      const key = Symbol.for(name);
      (function visit(view) {
        try { view[key]?.setState(state); } catch {}
        for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
      })(window);
    }, {state, name:'blood.recorder' + this.#scope}).catch(() => {}))));
  }

  #receive({page}, message) {
    let data;
    try { data = JSON.parse(message); } catch { return; }
    if (data?.type === 'state') return this.#pageState();
    if (data?.type === 'action') {
      const action = checkedAction(data.action);
      if (!action || !this.#owner) return;
      if (this.#state.api) for (const key of ['ref','ariaSnapshot']) if (text(data[key])) action[key] = data[key];
      if (this.#options.generateAutoExpect && data.automatic === true && action.name === 'assertVisible')
        action.automatic = true;
      this.#record(page, action);
    } else if (data?.type === 'mode' && modes.has(data.mode)) {
      if (this.#pick || this.#state.api) return;
      this.#state.mode = data.mode;
      this.#state.recordAfterPick = data.recordAfterPick === true;
      if (count(data.revision)) this.#revision = Math.max(this.#revision, data.revision);
      return this.#publish().then(() => this.#push());
    } else if (data?.type === 'picked' && text(data.selector) && text(data.ariaSnapshot)) {
      const pick = this.#pick;
      if (pick) {
        if (pick.page !== page) return;
        this.#pick = undefined;
        this.#state.mode = pick.mode;
        pick.resolve(page.locator(data.selector));
        return this.#apply();
      }
      const locator = formatLocator(findLanguage(this.#language).locator, data.selector);
      this.#options.onInspect?.({selector:data.selector, locator, ariaSnapshot:data.ariaSnapshot});
      this.#push({locator, ariaSnapshot:data.ariaSnapshot, locatorError:null, ariaError:null});
    } else if (data?.type === 'perform' && this.#owner === 'app' && text(data.selector)) {
      const locator = page.locator(data.selector);
      return runWithInternal(true, () => {
        if (data.kind === 'hover') return locator.hover();
        if (data.kind === 'dblclick') return locator.dblclick();
        if (data.kind === 'click') return locator.click();
        if (data.kind === 'rightClick') return locator.click({button:'right'});
      });
    } else if (data?.type === 'resume' && (this.#paused.size || this.#context.debugger?.isPaused() || this.#state.paused)) {
      this.#resumeRequested = true;
      this.#resume();
      return this.#apply().then(() => this.#push());
    }
  }

  #alias(kind) {
    const index = this.#aliases[kind]++;
    return index ? kind + index : kind;
  }
  #track(page) {
    if (this.#pages.has(page)) return this.#pages.get(page);
    const item = {alias:this.#alias('page'), guid:'page@' + randomUUID().replaceAll('-', '')};
    this.#pages.set(page, item);
    const cause = page._opener && this.#cause(page._opener, SIGNAL_WINDOW);
    if (cause && !cause.signals.popup) {
      item.popup = true;
      this.#amend(cause, 'popup', item.alias);
    } else {
      this.#add(page, {name:'openPage', url:page.url()});
      if ((page.url() !== 'about:blank' || this.#options.recordInitialNavigation) && page.url()) this.#add(page, {name:'navigate', url:page.url()});
    }
    return item;
  }
  // The newest action, if it was a gesture on this page and is recent enough.
  #cause(page, window) {
    const last = this.#entries.at(-1);
    return last?.page === page && gestures.has(last.action.name) && performance.now() - last.time < window ? last : undefined;
  }
  #add(page, action) {
    const {alias, guid} = this.#pages.get(page);
    const entry = {page, alias, pageGuid:guid, action, signals:{}, time:performance.now()};
    this.#entries.push(entry);
    this.#log?.actionAdded?.(page, action, actionCode(entry));
    this.#changed();
  }
  #amend(entry, name, alias) {
    entry.signals[name] = alias;
    this.#log?.signalAdded?.(entry.page, {name, ...(typeof alias === 'string' && {alias})}, actionCode(entry));
    this.#changed();
  }
  #record(page, action) {
    this.#track(page);
    const last = this.#entries.at(-1);
    const same = last?.page === page && last.action.selector === action.selector && !Object.keys(last.signals).length;
    const replaces = same && last.action.name === action.name && (
      action.name === 'fill' || action.name === 'setInputFiles' ||
      (action.name === 'click' && action.button === last.action.button && action.clickCount > 1 && action.clickCount === last.action.clickCount + 1));
    if (!replaces) return this.#add(page, action);
    last.action = action;
    last.time = performance.now();
    this.#log?.actionUpdated?.(page, action, actionCode(last));
    this.#changed();
  }
  #signal(page, name) {
    if (!this.#owner || !page) return;
    const cause = this.#cause(page, SIGNAL_WINDOW);
    if (cause) this.#amend(cause, name, cause.signals[name] ?? this.#alias(name));
    else this.#log?.signalAdded?.(page, {name}, '');
  }
  #navigated(page, url) {
    if (!this.#owner) return;
    const item = this.#track(page);
    this.#push();
    if (item.popup) {
      if (url !== 'about:blank') item.popup = false;
      return;
    }
    const cause = this.#cause(page, NAVIGATION_WINDOW);
    if (cause) {
      cause.signals.navigation ??= true;
      return;
    }
    const last = this.#entries.at(-1);
    if (last?.page === page && last.action.name === 'navigate') {
      last.action = {name:'navigate', url};
      this.#log?.actionUpdated?.(page, last.action, actionCode(last));
      this.#changed();
    } else this.#add(page, {name:'navigate', url});
  }
  #closed(page) {
    if (!this.#owner || this.#context.isClosed() || !this.#pages.has(page)) return;
    this.#add(page, {name:'closePage'});
    this.#pages.delete(page);
    this.#changed();
  }

  sources() {
    const options = {
      browserName:this.#context._driver.engine, launchOptions:{headless:false}, contextOptions:{},
      ...this.#options.sourceOptions,
    };
    return languages.map(language => generateSource(language, this.#entries, options));
  }
  #scheduled = false;
  #changed() {
    if (this.#scheduled || (!this.#app && !this.#options.onSource)) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (!this.#owner) return;
      const sources = this.sources();
      const source = sources.find(source => source.id === this.#language);
      this.#options.onSource?.(source.text, source);
      this.#push({sources});
    });
  }

  // Send only the newest state when the inspector falls behind.
  #push(update = {}) {
    const app = this.#app;
    if (!app) return;
    const url = this.#context.pages()[0]?.url();
    const isPaused = this.#paused.size > 0 || !!this.#context.debugger?.isPaused();
    app.pending = {...app.pending, mode:this.#state.mode, paused:isPaused, language:this.#language,
      title:'Playwright Inspector' + (url ? ' - ' + url : ''), ...update};
    app.sending ??= (async () => {
      try {
        while (app.pending) {
          const next = app.pending;
          app.pending = undefined;
          await app.page.evaluate(next => window.__inspector_update(next), next);
        }
      } catch (error) {
        if (!app.page.isClosed() && this.#app === app) throw error;
      } finally { app.sending = undefined; }
    })();
    app.sending.catch(error => { app.failure = error; });
  }
  async #openApp() {
    if (this.#app) return;
    const engines = await import('../index.js');
    // Prefer Chromium for the inspector itself, whatever engine is recorded.
    let browser, page;
    for (const engine of new Set(['chromium', this.#context._driver.engine])) {
      try {
        browser = await engines[engine].launch({headless:!this.#context._browser._headed});
        page = await browser.newPage();
        break;
      } catch (error) {
        await browser?.close().catch(() => {});
        if (engine === this.#context._driver.engine) throw error;
      }
    }
    try {
      await page.setContent(appHTML);
      await page.exposeBinding('__inspector_dispatch', (_, message) => this.#appEvent(JSON.parse(message)));
      await page.evaluate(installApp, {languages:languages.map(({id, label, group}) => ({id, label, group})), underTest:underTest()});
    } catch (error) { await browser.close().catch(() => {}); throw error; }
    const app = this.#app = {browser, page};
    page.on('close', () => { if (this.#app === app) this.stop().catch(() => {}); });
    if (underTest()) {
      const endpoint = 'blood-inspector:' + randomUUID();
      inspectorsForTest.set(endpoint, browser);
      browser.on('disconnected', () => inspectorsForTest.delete(endpoint));
      this.#context.recorderAppForTest = {wsEndpointForTest:endpoint, close:() => this.stop()};
    }
    this.#push({sources:this.sources()});
  }
  async #appEvent(message) {
    if (message.type === 'mode') {
      const {mode} = this.#state;
      if (message.mode === 'inspecting') this.#state.recordAfterPick = mode === 'recording';
      this.#state.mode = message.mode === mode ? 'none' : message.mode;
      if (message.mode === 'recording' && (this.#paused.size || this.#context.debugger?.isPaused()) && this.#state.mode === 'recording') this.#language = 'playwright-test';
    } else if (message.type === 'clear') {
      this.#entries = [];
      for (const [page, {alias, guid}] of this.#pages) {
        const base = {page, alias, pageGuid:guid, signals:{}, time:0};
        this.#entries.push({...base, action:{name:'openPage', url:page.url()}});
        if (page.url() !== 'about:blank') this.#entries.push({...base, action:{name:'navigate', url:page.url()}});
      }
      this.#changed();
      return;
    } else if (message.type === 'language') this.#language = findLanguage(message.language).id;
    else if (message.type === 'autoAssert') this.#state.autoAssert = message.value === true;
    else if (message.type === 'resume') this.#resume();
    else if (message.type === 'step') {
      const dbg = this.#context.debugger;
      if (dbg?.isPaused()) {
        await dbg.next();
      } else {
        this.#resume();
      }
      await this.#apply();
      this.#push();
      return;
    }
    else if (message.type === 'locator' || message.type === 'aria') {
      let failure = null;
      this.#state.highlight = undefined;
      if (message.text.trim()) {
        try {
          this.#state.highlight = message.type === 'locator' ? parseLocator(message.text, findLanguage(this.#language).locator)(this.#testId)
            : 'aria-template=' + await command(this.#context, 'recorder.ariaTemplate', message.text);
        } catch (error) {
          failure = {text:message.text, start:message.text.trimEnd().lastIndexOf('\n') + 1, message:error.message};
        }
      }
      await this.#apply();
      this.#push({[message.type + 'Error']:failure});
      return;
    }
    await this.#apply();
    this.#push();
  }
}
