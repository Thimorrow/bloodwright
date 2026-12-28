// One browser session: tabs, dialogs, downloads and routes that outlive a command.
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';

const delay = ms => new Promise(done => setTimeout(done, ms));
const settle = 500;
const lowerHeaders = headers => Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
const consoleArgsText = args => (args ?? []).map(arg =>
  arg.value !== undefined ? String(arg.value) : arg.unserializableValue ?? arg.description ?? '').join(' ');

class Tab {
  modal = undefined;
  requests = [];
  firstRequest = 0;
  messages = [];
  firstMessage = 0;
  title = '';
  #waiters = new Set();
  #swCdp = undefined;
  #swReady = Promise.resolve();
  #swSessions = new Set();
  #swPending = new Set();
  #swRequests = new Map();
  #swMsgId = 0;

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
    page.on('close', () => {
      this.#swCdp?.detach().catch(() => {});
      this.#swCdp = undefined;
      this.#swSessions.clear();
      session.forget(this);
    });
    if (page._driver?.engine === 'chromium') this.#swReady = this.#attachServiceWorkers().catch(() => {});
  }
  async #attachServiceWorkers() {
    const context = this.page.context();
    const cdp = await context.newCDPSession(this.page);
    this.#swCdp = cdp;
    const send = (sessionId, method, params = {}) =>
      cdp.send('Target.sendMessageToTarget', {sessionId, message:JSON.stringify({id:++this.#swMsgId, method, params})});
    const pendingReplies = new Map();
    const call = (sessionId, method, params = {}) => new Promise((done, reject) => {
      const id = ++this.#swMsgId;
      pendingReplies.set(id, {done, reject});
      cdp.send('Target.sendMessageToTarget', {sessionId, message:JSON.stringify({id, method, params})})
        .catch(error => { pendingReplies.delete(id); reject(error); });
    });
    cdp.on('Target.attachedToTarget', ({sessionId, targetInfo}) => {
      if (targetInfo.type !== 'service_worker') {
        send(sessionId, 'Runtime.runIfWaitingForDebugger').catch(() => {});
        cdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
        return;
      }
      this.#swSessions.add(sessionId);
      const task = (async () => {
        try {
          // The context already emits worker console events to in-scope pages.
          // Keep this second session for the CLI's network response bodies.
          if (!context._serviceWorkers) await send(sessionId, 'Runtime.enable');
          await send(sessionId, 'Network.enable');
        } catch {}
        finally {
          await send(sessionId, 'Runtime.runIfWaitingForDebugger').catch(() => {});
        }
      })();
      this.#swPending.add(task);
      task.finally(() => this.#swPending.delete(task));
    });
    cdp.on('Target.detachedFromTarget', ({sessionId}) => {
      this.#swSessions.delete(sessionId);
    });
    cdp.on('Target.receivedMessageFromTarget', ({sessionId, message}) => {
      let data;
      try { data = JSON.parse(message); } catch { return; }
      if (data.id !== undefined) {
        const entry = pendingReplies.get(data.id);
        if (!entry) return;
        pendingReplies.delete(data.id);
        if (data.error) entry.reject(Error(data.error.message || String(data.error)));
        else entry.done(data.result);
        return;
      }
      const {method, params} = data;
      if (method === 'Runtime.consoleAPICalled') {
        const type = params.type || 'log';
        const level = type === 'assert' ? 'error' : ['error', 'warning', 'debug'].includes(type) ? type : 'info';
        const frame = params.stackTrace?.callFrames?.[0];
        const url = frame?.url ?? '';
        const line = (frame?.lineNumber ?? 0) + 1;
        this.#log(level, `[${type.toUpperCase()}] ${consoleArgsText(params.args)} @ ${url}:${line}`);
      } else if (method === 'Network.requestWillBeSent') {
        const req = params.request;
        const reqHeaders = lowerHeaders(req.headers);
        let reply = null;
        let failure = null;
        const resourceType = (params.type || 'fetch').toLowerCase();
        const key = `${sessionId}:${params.requestId}`;
        const entry = {
          isServiceWorker:true,
          _timestamp:params.timestamp,
          method:() => req.method,
          url:() => req.url,
          resourceType:() => resourceType,
          isNavigationRequest:() => false,
          existingResponse:() => reply,
          failure:() => failure,
          allHeaders:async () => reqHeaders,
          headers:() => reqHeaders,
          postData:() => req.postData ?? null,
          _setResponse(res) {
            const resHeaders = lowerHeaders(res.headers);
            const readBody = async () => {
              const result = await call(sessionId, 'Network.getResponseBody', {requestId:params.requestId});
              return result.base64Encoded ? Buffer.from(result.body, 'base64') : Buffer.from(result.body, 'utf8');
            };
            reply = {
              status:() => res.status,
              statusText:() => res.statusText || '',
              headers:() => resHeaders,
              allHeaders:async () => resHeaders,
              body:readBody,
              text:async () => (await readBody()).toString('utf8'),
            };
          },
          _setFailure(errorText) { failure = {errorText}; },
        };
        this.#swRequests.set(key, entry);
        this.requests.push(entry);
        if (this.requests.length > 5000) this.requests[this.requests.length - 5001] = undefined;
      } else if (method === 'Network.responseReceived') {
        this.#swRequests.get(`${sessionId}:${params.requestId}`)?._setResponse(params.response);
      } else if (method === 'Network.loadingFailed') {
        this.#swRequests.get(`${sessionId}:${params.requestId}`)?._setFailure(params.errorText || 'Failed');
      }
    });
    await cdp.send('Target.setAutoAttach', {
      autoAttach:true, waitForDebuggerOnStart:true, flatten:false,
      filter:[{type:'service_worker'}],
    });
  }
  async waitForServiceWorkers() { await this.#swReady; }
  #log(level, text) {
    this.messages.push({level, text});
    // Keep positions stable and memory bounded, as for requests.
    if (this.messages.length > 5000) this.messages[this.messages.length - 5001] = undefined;
  }
  count(level, all) { return this.messages.slice(all ? 0 : this.firstMessage).filter(message => message?.level === level).length; }
  // A round trip delivers events that arrived since the previous command.
  async drain() {
    await this.page.title();
    await this.#swReady;
    if (this.#swPending.size) await Promise.allSettled([...this.#swPending]);
    if (this.#swSessions.size) await delay(30);
  }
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
  recording = false;
  recordedActions = [];
  video = undefined;
  videoActions = undefined;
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

  videoPath(index) {
    if (!index) return this.video.basePath;
    const ext = extname(this.video.basePath);
    return this.video.basePath.slice(0, this.video.basePath.length - ext.length) + `-${index}${ext}`;
  }
  async startVideoForTab(tab) {
    if (!this.video || this.video.active.has(tab)) return;
    const path = this.videoPath(this.video.nextIndex++);
    const options = {path};
    if (this.video.size) options.size = this.video.size;
    if (this.video.fps !== undefined) options.fps = this.video.fps;
    if (this.video.cursor && !this.videoActions)
      await tab.page.screencast.showActions({duration:0, cursor:'pointer', style:{title:'display:none'}});
    await tab.page.screencast.start(options);
    this.video.active.set(tab, path);
    this.video.files.push(path);
  }
  async stopVideoForTab(tab) {
    if (!this.video) return;
    const path = this.video.active.get(tab);
    if (!path) return;
    this.video.active.delete(tab);
    await tab.page.screencast.stop();
    if (this.video.cursor && !this.videoActions && !tab.page.isClosed())
      await tab.page.screencast.hideActions().catch(() => {});
  }
  async startVideo({basePath, size, fps, cursor}) {
    this.video = {basePath, size, fps, cursor, nextIndex:0, files:[], active:new Map()};
    try {
      for (const tab of this.tabs) await this.startVideoForTab(tab);
    } catch (error) {
      await this.stopVideo().catch(() => {});
      throw error;
    }
  }
  async stopVideo() {
    if (!this.video) return [];
    const current = this.video;
    const errors = [];
    for (const tab of [...current.active.keys()]) {
      try { await this.stopVideoForTab(tab); }
      catch (error) { errors.push(error); }
    }
    this.video = undefined;
    if (errors.length && !current.files.length) throw errors[0];
    return current.files;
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
    if (this.videoActions) await tab.page.screencast.showActions(this.videoActions);
    if (this.video) await this.startVideoForTab(tab);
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
    await tab.waitForServiceWorkers();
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
