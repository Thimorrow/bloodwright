// One browser session: tabs, dialogs, downloads and routes that outlive a command.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

const delay = ms => new Promise(done => setTimeout(done, ms));
const settle = 500;

class Tab {
  modal = undefined;
  requests = [];
  firstRequest = 0;
  messages = [];
  firstMessage = 0;
  title = '';
  #waiters = new Set();

  constructor(session, page, isolated) {
    Object.assign(this, {session, page, isolated});
    page.on('dialog', dialog => this.#open({type:'dialog', dialog, clearedBy:'dialog-accept or dialog-dismiss',
      description:`"${dialog.type()}" dialog with message "${dialog.message()}"`}));
    page.on('dialogclosed', dialog => { if (this.modal?.dialog === dialog) this.modal = undefined; });
    page.on('filechooser', chooser => this.#open({type:'chooser', chooser, clearedBy:'upload', description:'File chooser'}));
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        this.firstRequest = this.requests.length;
        this.firstMessage = this.messages.length;
      }
      this.requests.push(request);
      if (this.requests.length > 5000) this.requests[this.requests.length - 5001] = undefined;
    });
    page.on('console', message => {
      const type = message.type(), {url, lineNumber} = message.location();
      const level = type === 'assert' ? 'error' : ['error', 'warning', 'debug'].includes(type) ? type : 'info';
      this.#log(level, `[${type.toUpperCase()}] ${message.text()} @ ${url}:${lineNumber + 1}`);
    });
    page.on('pageerror', error => this.#log('error', String(error?.stack || error?.message || error)));
    page.on('download', download => session.download(download));
    page.on('close', () => session.forget(this));
  }
  #log(level, text) {
    this.messages.push({level, text});
    // Keep positions stable and memory bounded, as for requests.
    if (this.messages.length > 5000) this.messages[this.messages.length - 5001] = undefined;
  }
  count(level, all) { return this.messages.slice(all ? 0 : this.firstMessage).filter(message => message?.level === level).length; }
  // A round trip delivers events that arrived since the previous command.
  async drain() { await this.page.title(); }
  #open(modal) {
    this.modal = modal;
    for (const wake of this.#waiters) wake();
  }
  // A dialog blocks the page, so the action that opened it cannot finish. Return
  // to the user and let the action settle when the dialog is handled.
  async race(action) {
    let wake;
    const opened = new Promise(done => { wake = done; this.#waiters.add(done); });
    const running = Promise.resolve().then(action);
    this.pending = running.catch(() => {});
    try { await Promise.race([running, opened]); }
    finally { this.#waiters.delete(wake); }
  }
  // Also wait for the requests that the action started.
  async complete(action) {
    const started = [];
    const listener = request => started.push(request);
    await this.race(async () => {
      this.page.on('request', listener);
      try {
        await action();
        await delay(settle);
      } catch (error) {
        // An aborted navigation still commits an error page a moment later.
        // Let it land here, or it interrupts the next command's navigation.
        await delay(settle);
        if (started.some(request => request.isNavigationRequest()))
          await this.page.waitForLoadState('load', {timeout:2000}).catch(() => {});
        throw error;
      } finally { this.page.off('request', listener); }
      if (!started.length) return;
      if (started.some(request => request.isNavigationRequest())) {
        await this.page.waitForLoadState('load', {timeout:10000}).catch(() => {});
        return;
      }
      await Promise.race([delay(5000), Promise.all(started.map(request => request.response().catch(() => {})))]);
      await delay(settle);
    });
  }
}

export class Session {
  tabs = [];
  tab = undefined;
  routes = [];
  #contexts = new Map();
  #events = [];
  #names = new Set();
  #header = '';

  constructor(browser, config) {
    this.browser = browser;
    this.config = config;
    this.outputDir = config.outputDir;
    this.actionOptions = {timeout:config.timeouts.action};
    this.navigationOptions = {timeout:config.timeouts.navigation};
  }

  // Route handlers from run-code can fail outside of its promise.
  failure() {
    this.stopWaiting?.();
    return new Promise((done, reject) => { this.stopWaiting = done; this.fail = reject; });
  }

  async context(isolated = '') {
    const existing = this.#contexts.get(isolated);
    if (existing) return existing;
    const {contextOptions, isolated:inMemory} = this.config.browser;
    // A browser attached by server name already has the owner's pages.
    if (!isolated && !inMemory && !this.browser.contexts().length) await this.browser._attachShared?.();
    const context = (!isolated && !inMemory ? this.browser.contexts()[0] : undefined) ??
      await this.browser.newContext({acceptDownloads:true, ...contextOptions});
    this.#contexts.set(isolated, context);
    context.on('page', page => this.#adopt(page, isolated));
    for (const page of context.pages()) this.#adopt(page, isolated);
    for (const entry of this.routes) await context.route(entry.pattern, entry.handler);
    return context;
  }
  #adopt(page, isolated) {
    let tab = this.tabs.find(item => item.page === page);
    if (!tab) {
      tab = new Tab(this, page, isolated);
      this.tabs.push(tab);
      this.tab ??= tab;
    }
    return tab;
  }
  async newTab(isolated) {
    const context = await this.context(isolated);
    const page = await context.newPage();
    const tab = this.#adopt(page, isolated ?? '');
    return this.tab = tab;
  }
  async ensureTab() { return this.tab ?? await this.newTab(); }
  forget(tab) {
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (this.tab !== tab) return;
    this.tab = this.tabs[Math.min(index, this.tabs.length - 1)];
    this.#events.push(() => `- Current tab was closed: ${tab.page.url()}`);
  }
  get contexts() { return [...this.#contexts.values()]; }

  async navigate(tab, url) {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url) && !/^(about|data|blob|javascript):/i.test(url))
      url = (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/.test(url) ? 'http://' : 'https://') + url;
    await tab.race(async () => {
      await tab.page.goto(url, {waitUntil:'domcontentloaded', ...this.navigationOptions});
      await tab.page.waitForLoadState('load', {timeout:5000}).catch(() => {});
    });
    return url;
  }

  download(download) {
    // The page chooses this name. Only use its last component.
    const suggested = download.suggestedFilename();
    const safe = basename(suggested.replaceAll('\\', '/')).replace(/[\x00-\x1f]/g, '_').replace(/^\.+$/, '') || 'download';
    const ext = extname(safe), stem = safe.slice(0, safe.length - ext.length);
    let file, count = 0;
    do file = join(this.outputDir, count ? `${stem}-${count}${ext}` : safe), count++;
    while (this.#names.has(file) || existsSync(file));
    this.#names.add(file);
    this.#events.push(() => `- Downloading file ${suggested} ...`);
    mkdir(this.outputDir, {recursive:true}).then(() => download.saveAs(file)).then(
      () => this.#events.push(response => `- Downloaded file ${suggested} to "${response.link(file)}"`),
      error => this.#events.push(() => `- Download of ${suggested} failed: ${error.message.split('\n')[0]}`));
  }
  takeEvents(response) { return this.#events.splice(0).map(render => render(response)); }

  async #refresh() {
    for (const tab of this.tabs) {
      // Titles cannot be read behind a dialog. Keep the last one.
      if (!tab.modal?.dialog) await tab.race(async () => { tab.title = await tab.page.title(); }).catch(() => {});
    }
  }
  tabLines() {
    if (!this.tabs.length) return ['No open tabs. Navigate to a URL to create one.'];
    return this.tabs.map((tab, index) => `- ${index}:${tab === this.tab ? ' (current)' : ''} [${tab.title}](${tab.page.url()})` +
      (tab.isolated ? ` [isolatedContext: ${tab.isolated}]` : ''));
  }
  async listTabs() { await this.#refresh(); return this.tabLines(); }
  // Undefined means that the page looks the same as after the previous command.
  async header(always) {
    await this.#refresh();
    const {tab} = this;
    if (!tab) return always ? ['- No open tabs'] : undefined;
    const lines = [`- Page URL: ${tab.page.url()}`];
    if (tab.title) lines.push(`- Page Title: ${tab.title}`);
    const errors = tab.count('error'), warnings = tab.count('warning');
    if (errors || warnings) lines.push(`- Console: ${errors} errors, ${warnings} warnings`);
    if (tab.isolated) lines.push(`- Isolated context: ${tab.isolated}`);
    const webmcpCount = await this.webmcpCount(tab);
    if (webmcpCount) lines.push(`- ${webmcpCount} webmcp tool${webmcpCount === 1 ? '' : 's'} available on the page`);
    const key = JSON.stringify([lines, this.tabLines()]);
    const changed = key !== this.#header;
    this.#header = key;
    return always || changed ? lines : undefined;
  }

  async webmcpTools(tab) {
    if (!tab?.page) return [];
    const results = [];
    const frames = tab.page.frames();
    const urlCounts = new Map();
    for (const frame of frames) {
      try {
        const list = await frame.webmcp.tools({timeout:2000});
        if (list.length) {
          const url = frame.url();
          urlCounts.set(url, (urlCounts.get(url) ?? 0) + 1);
          results.push({frame, url, tools:list, isMain:frame === tab.page.mainFrame()});
        }
      } catch {
        // WebMCP disabled or frame navigated away.
      }
    }
    const urlIndex = new Map();
    const flat = [];
    for (const entry of results) {
      const idx = (urlIndex.get(entry.url) ?? 0) + 1;
      urlIndex.set(entry.url, idx);
      const label = (urlCounts.get(entry.url) ?? 0) > 1 ? `${entry.url} (frame ${idx})` : entry.url;
      for (const tool of entry.tools) flat.push({...tool, frame:entry.frame, frameUrl:entry.url, frameLabel:label, isMain:entry.isMain});
    }
    return flat;
  }
  async webmcpCount(tab) {
    return (await this.webmcpTools(tab)).length;
  }

  async addRoute(entry) {
    this.routes.push(entry);
    for (const context of this.contexts) await context.route(entry.pattern, entry.handler);
  }
  async removeRoutes(pattern) {
    const removed = this.routes.filter(entry => pattern === undefined || entry.pattern === pattern);
    this.routes = this.routes.filter(entry => !removed.includes(entry));
    for (const context of this.contexts)
      for (const entry of removed) await context.unroute(entry.pattern, entry.handler);
    return removed.length;
  }
}
