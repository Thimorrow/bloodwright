import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dirname, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { installEvents, installPageEvents } from './events.js';
import { waitForSelector } from './selector-wait.js';
import { checkEvaluationOptions, frameChain, installHandles, ElementHandle, serializeArgument } from './handles.js';
import { actionProgress, installInput, pointerOptions, tapOptions } from './input.js';
import { installTracing } from './tracing.js';
import { captureLocation, installDebugger, installDebuggerPage } from './debugger.js';
import { initializeStorage, installPageStorage, installStorage, recordStorageOrigin, storageOrigins } from './storage.js';
import { createCredentials } from './credentials.js';
import { Queries, Locator, selectors, customEngines, testIdAttribute } from './locators.js';
export { selectors };
export { errors } from './errors.js';
export { devices } from './third_party/device-descriptors.js';
import { documentReplaced, installBindings, installContextBindings } from './bindings.js';
import { checkWindowViewport, contextMediaOptions, installCapture, normalizeViewportSize } from './capture.js';
import { attachBrowser, attachPage, closeSessions, installCoverage } from './coverage.js';
import { installTraceCoverage } from './istanbul-coverage.js';
import { dropPayload, installUploads, normalizeUploadPayload } from './uploads.js';
export { request, APIResponse, APIRequestContext } from './api.js';
import { installRoutes } from './routes.js';
import { installHar } from './har.js';
import { installHarTracing } from './har-tracing.js';
import { checkRecordHar, observeHarPage, recordHar, saveHars, settleHarPage } from './har-recorder.js';
import { installWebSocketRoutes } from './websocket-routes.js';
import { installServiceWorkers } from './service-workers.js';
import { installNetwork, headerList, resolveURL, matchesURL as urlMatches } from './network.js';
import { formatErrorStack, TimeoutError } from './errors.js';
import { abortable, command, outsideOperation, pause, settled, trackCallLog } from './abort.js';
import { browserRequests, contextRequestCertificates } from './api.js';
import { installCloseHook, launchOptions, checkLaunchArgs, checkLaunchOnly, ignoredDefaults, connect as connectCDP, launchPersistent, requireFreePort, runBeforeLaunch, watchBrowser } from './attachment.js';
import { browserExecutablePath, Driver, fixtureBrowsers } from './driver.js';
import { Clock } from './clock.js';
import { driverProxy, launchProxy, normalizeProxySettings, proxyLogin } from './proxy.js';
import { Screencast } from './screencast.js';
import { installScreencastActions } from './screencast-actions.js';
import { hooks } from './instrumentation.js';
import { runLocatorHandlers } from './locator-handlers.js';
import { WebMCP } from './webmcp.js';
import { logCalls } from './logger.js';
import { channelExecutable } from './channels.js';
import { disconnectFromReusedContext, newContextForReuse, rememberReuseShape } from './reuse.js';
import { chromium, firefox, webkit, blood, _android, _registerBrowserImpl } from './browser-types.js';
export { chromium, firefox, webkit, blood, _android };

function httpCredentials(input) {
  if (input === null) return '[]';
  const items = Array.isArray(input) ? input : [input];
  return JSON.stringify(items.map(item => {
    if (typeof item?.username !== 'string' || typeof item.password !== 'string')
      throw TypeError('httpCredentials must include a username and password');
    const { username, password } = item;
    if (item.origin === undefined) return { username, password };
    let url;
    try { url = new URL(item.origin); } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash)
      throw TypeError('httpCredentials.origin must be an HTTP or HTTPS origin');
    return { username, password, origin: url.origin };
  }));
}

export function _browserTypeImpl(type, engine) {
  return {
    async launch(options = {}) {
      options = launchOptions(type, options);
      checkLaunchOnly(options);
      if (options.userDataDir !== undefined)
        throw Error('userDataDir option is not supported in `browserType.launch`. Use `browserType.launchPersistentContext` instead');
      if (engine === 'blood' && options.headless === false)
        throw Error('Blood Browser only supports headless launches');
      const grid = (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && options.__testHookSeleniumRemoteURL) || process.env.SELENIUM_REMOTE_URL || '';
      if (grid) return (await import('./selenium.js')).launchSelenium(Browser, type, grid, options);
      const channel = !options.executablePath && channelExecutable(engine, options.channel);
      if (channel) options = {...options, executablePath:channel};
      const args = checkLaunchArgs(engine, options.args);
      const ignored = ignoredDefaults(engine, options.ignoreDefaultArgs);
      const proxy = launchProxy(options.proxy);
      const headed = options.headless === false;
      // Otherwise start the driver now, with the environment the caller has set.
      if (args) await requireFreePort(args);
      let browser;
      try {
        return await runBeforeLaunch(options, async () => {
          // The driver reads the environment while it is constructed.
          browser = withEnvironment(options.env, () => new Browser(type, { ...options, proxy, engine,
            setup: args || Object.keys(ignored).length || proxy || headed ?
              {args, ...(headed && {headed}), ...ignored, proxy:driverProxy(proxy)} : undefined }));
          await browser._driver.ready();
          if (args) await watchBrowser(browser, args);
          installCloseHook(browser, options);
          hooks.browserLaunched?.(browser);
          return browser;
        }, options.executablePath || browserExecutablePath(engine, headed));
      } catch (error) {
        // A timeout can win while ready() is still waiting for browser.version.
        if (browser) {
          browser._driver.abort(error);
          await browser.close().catch(() => {});
        }
        throw error;
      }
    },
    async launchPersistentContext(userDataDir, options) {
      return launchPersistent(Browser, type, userDataDir, launchOptions(type, options));
    },
    connectOverCDP: (endpoint, options) => connectCDP(Browser, type, endpoint, options),
    connect: async (endpoint, options) => (await import('./browser-server.js')).connect(Browser, type, endpoint, options),
    launchServer: async options => (await import('./browser-server.js')).launchServer(type, launchOptions(type, options)),
  };
}
_registerBrowserImpl(_browserTypeImpl);

// Overlay the caller's variables for one synchronous spawn, then restore them.
function withEnvironment(env, spawn) {
  if (!env || env === process.env) return spawn();
  const saved = Object.keys(env).map(name => [name, process.env[name]]);
  const set = (name, value) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = String(value);
  };
  try {
    for (const [name] of saved) set(name, env[name]);
    return spawn();
  } finally {
    for (const [name, value] of saved) set(name, value);
  }
}

// Match Playwright's context defaults. A null viewport keeps the native window size.
function contextMetrics({ viewport, screen, deviceScaleFactor, isMobile }) {
  if (isMobile !== undefined && typeof isMobile !== 'boolean') throw new TypeError('isMobile must be a boolean');
  if (deviceScaleFactor !== undefined && !(Number.isFinite(deviceScaleFactor) && deviceScaleFactor > 0))
    throw new TypeError('deviceScaleFactor must be a positive number');
  if (viewport === null) {
    if (deviceScaleFactor !== undefined) throw new Error('"deviceScaleFactor" option is not supported with null "viewport"');
    if (isMobile) throw new Error('"isMobile" option is not supported with null "viewport"');
    return {};
  }
  return {
    viewport: normalizeViewportSize(viewport ?? { width: 1280, height: 720 }, 'viewport'),
    screen: screen === undefined ? undefined : normalizeViewportSize(screen, 'screen'),
    deviceScaleFactor, isMobile,
  };
}

function contextSettings(browser, options, downloadsPath, recordVideo, downloadsFlat, certificates) {
  if (options.serviceWorkers !== undefined && !['allow','block'].includes(options.serviceWorkers))
    throw TypeError('serviceWorkers must be "allow" or "block"');
  if (options.strictSelectors !== undefined && typeof options.strictSelectors !== 'boolean') throw TypeError('strictSelectors must be a boolean');
  if (options.locateOnlyVisible !== undefined && typeof options.locateOnlyVisible !== 'boolean') throw TypeError('locateOnlyVisible must be a boolean');
  if (options.offline !== undefined && typeof options.offline !== 'boolean') throw TypeError('offline must be a boolean');
  const credentials = options.httpCredentials === undefined ? undefined : httpCredentials(options.httpCredentials);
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
  const har = checkRecordHar(options.recordHar);
  const metrics = contextMetrics(options);
  checkWindowViewport(browser, metrics.viewport);
  const proxy = normalizeProxySettings(options.proxy);
  const media = contextMediaOptions(options);
  if (Object.keys(media).length) emulation.mediaOptions = JSON.stringify(media);
  const video = options.recordVideo ? recordVideo(options.recordVideo, metrics.viewport) : undefined;
  const settings = { ...emulation, ...metrics, video, downloadsPath, downloadsFlat: downloadsFlat || undefined, acceptDownloads:options.acceptDownloads, hasTouch:options.hasTouch, proxy:driverProxy(proxy) };
  const installCertificates = contextRequestCertificates(certificates?.entries ?? options.clientCertificates);
  return {settings, credentials, headers, apply(context) {
    installCertificates(context);
    // New workers and emulated subframes can start paused even when the
    // test is only waiting on a server, without any page event listeners.
    context._strictSelectors = options.strictSelectors ?? false;
    context._locateOnlyVisible = options.locateOnlyVisible ?? false;
    // Recording also needs the frames while the test is idle.
    context._watchTargets = !!video || (!!context._driver.version && context._driver.engine !== 'firefox');
    context._video = video?.key;
    context._viewport = metrics.viewport ?? null;
    context._media = media;
    context._isMobile = !!metrics.isMobile;
    context._ignoreHTTPSErrors = options.ignoreHTTPSErrors === true;
    if (context._driver.engine === 'webkit' && process.platform === 'win32')
      context._language = emulation.locale || 'en-US';
    context._headers = headers;
    context._scriptsDisabled = options.javaScriptEnabled === false;
    context._baseURL = baseURL;
    context._userAgent = emulation.userAgent;
    context._httpCredentials = options.httpCredentials;
    context._proxy = proxy ?? context._browser._proxy;
    if (certificates) Object.defineProperty(context, '_certificates', {value:certificates});
    // The certificate proxy logs in to the caller's proxy itself.
    context._proxyLogin = certificates ? [] : proxyLogin(context._driver.engine, context._proxy);
    context._logger = options.logger ?? context._browser._logger;
    logCalls(context, 'browserContext', context._logger);
    if (har) recordHar(context, har);
    return context;
  }};
}

// Everything else a context is created with cannot change afterwards. These are
// the exceptions of Playwright 1.66.1.
const REUSABLE = ['colorScheme', 'forcedColors', 'reducedMotion', 'contrast', 'screen', 'userAgent', 'viewport', 'storageState'];
function reuseKey(options) {
  const fixed = Object.entries(options).filter(([key, value]) => value !== undefined && !REUSABLE.includes(key));
  return JSON.stringify(fixed.sort(([a], [b]) => a < b ? -1 : 1),
    (_, value) => typeof value === 'function' || value instanceof RegExp ? String(value) : value);
}

// The in-page console helpers of PWDEBUG=console, from the injected library.
async function consoleHelpers(driver) {
  const library = await driver.send('recorder.source');
  const options = {isUnderTest:false, sdkLanguage:'javascript', testIdAttributeName:testIdAttribute(), stableRafCount:1,
    browserName:driver.engine, isUtilityWorld:false, customEngines:[]};
  return `(() => { const module = {};\n${library}\n;
    new (module.exports.InjectedScript())(window, ${JSON.stringify(options)}).consoleApi.install();
  })()`;
}

class Browser {
  _contexts = new Set();
  #closed = false;
  #launchOptions;
  #isolated = new Set();
  #type;

  constructor(type, options) {
    if (type.name() === 'webkit' && process.platform === 'win32') this.#launchOptions = {...options};
    this.#type = type;
    if (fixtureBrowsers) this.options = {sdkLanguage:'javascript'};
    if (options.tracesDir !== undefined) this._tracesDir = resolve(options.tracesDir);
    const downloadsPath = options.downloadsPath ?? options.artifactsDir;
    if (downloadsPath !== undefined) this._downloadsPath = resolve(downloadsPath);
    this._downloadsFlat = options.downloadsPath === undefined && options.artifactsDir !== undefined;
    this._proxy = options.proxy;
    this._launchArgs = options.setup?.args;
    this._headed = !!options.setup?.headed;
    this._artifactsDir = options.artifactsDir;
    // A remote browser records into the artifacts directory of its server.
    this._recordVideo = (video, viewport) => this._driver.videos.configure(
      this._remote ? {...video, dir:undefined} : video, viewport, this._remote?.artifactsDir ?? options.artifactsDir, type._videoEncoder);
    installEvents(this);
    this._driver = new Driver(options, () => {
      for (const child of this.#isolated) child.close().catch(() => {});
      fixtureBrowsers?.delete(this);
      this.#closed = true;
      this._driver.videos?.disconnect();
      for (const context of this._contexts)
        context._didClose();
      this._driver._sessions.clear();
      closeSessions(this._driver);
      this._releaseSession?.().catch(() => {});
      if (!this._remote) return void this._emit('disconnected', this);
      // Pending operations of a remote browser report their failure first.
      this._ended = new Promise(resolve => setImmediate(() => {
        try { this._emit('disconnected', this); } finally { resolve(); }
      }));
    });
    if (fixtureBrowsers) {
      fixtureBrowsers.add(this);
      this._connection = this._driver;
      this._driver._rootObject = type._connection._rootObject;
    }
    this._logger = options.logger;
    logCalls(this, 'browser', this._logger);
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      this._connection = this._driver;
      this._channel = {
        killForTests: () => this._driver.close({abort:true}),
        defaultUserAgentForTest: async () => JSON.parse(await this._driver.run(() => this._driver.send('browser.versionInfo'))),
      };
    }
  }

  browserType() { return this.#type; }
  version() { return this._version || this._driver.version; }
  contexts() { return [...this._contexts]; }
  isClosed() { return this.#closed; }
  isConnected() { return !this.#closed; }
  async _ensureVideos() {
    if (!this._driver.videos) {
      const { Videos } = await import('./video.js');
      this._driver.videos ??= new Videos(this._driver, !!this._remote);
    }
  }
  // The browser already owns this context and possibly some of its pages.
  _attachContext(options = {}, connection, certificates) {
    return this._driver.run(async () => {
      if (options.recordVideo) await this._ensureVideos();
      const {settings, credentials, headers, apply} = contextSettings(this, {...(connection && {viewport:null}), ...options, proxy:undefined}, this._downloadsPath, this._recordVideo, this._downloadsFlat, certificates);
      const value = JSON.stringify({...settings, ...connection});
      const {context:id, version, pages, serviceWorkers} = JSON.parse(await this._driver.send('browser.attach', {value}));
      this._version = version;
      const context = apply(new BrowserContext(this, id, false));
      context._default = true;
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') await options.__testHookBeforeSetStorageState?.();
      if (credentials) await this._driver.send('setHTTPCredentials', {context:id, value:credentials});
      if (headers) await this._driver.send('setContextHeaders', {context:id, value:JSON.stringify(headers)});
      await initializeStorage(context, options, (method, value) => this._driver.send(method, { context: id, value }));
      await this._driver.send('browser.settings');
      if (options.offline) await this._driver.send('setOffline', {context:id, value:'true'});
      this._contexts.add(context);
      this._emit('context', context);
      const adopted = new Map();
      for (const {id, url, opener} of pages) {
        const page = context._addPage(id, adopted.get(opener));
        page.mainFrame()._url = url;
        adopted.set(id, page);
        await context._preparePage(page);
        // Existing frames committed before this client subscribed to events.
        if (connection) await this._driver.send('frameTree', {context:context._id, page:id});
      }
      for (const {id, url} of serviceWorkers ?? []) {
        context._serviceWorkers.created(id, url);
      }
      return context;
    });
  }

  // A context which another client of a shared browser has created.
  _adoptContext(id, options) {
    return this._driver.run(async () => {
      const {settings, headers, apply} = contextSettings(this, {...options, proxy:undefined}, undefined, undefined, undefined);
      const {persistent} = options;
      // Its creator receives the downloads. Keep the directory they go to.
      await this._driver.send('browser.adoptContext', {value:JSON.stringify({...settings, id, noDefaults:true})});
      const context = apply(new BrowserContext(this, id, false));
      if (persistent) context._default = true;
      if (headers) await this._driver.send('setContextHeaders', {context:id, value:JSON.stringify(headers)});
      await initializeStorage(context, options, (method, value) => this._driver.send(method, {context:id, value}));
      if (options.offline) await this._driver.send('setOffline', {context:id, value:'true'});
      this._contexts.add(context);
      this._emit('context', context);
      return context;
    });
  }

  #defaults() { return (this._contextDefaults ?? hooks.contextDefaults)?.(); }

  async #createContext(owned, options = {}, reused, withPage = false, workerFixture = false) {
    const defaults = this.#defaults();
    if (defaults) options = {...defaults.options, ...options};
    // Windows WebKit shares curl proxy settings across contexts. Give each
    // override its own network process so it cannot change another context.
    if (this.#launchOptions && options.proxy !== undefined) {
      const child = await this.#type.launch({...this.#launchOptions, proxy:options.proxy});
      this.#isolated.add(child);
      try {
        child.#launchOptions = undefined;
        const context = await child._driver.run(() => child.#createContext(owned, {...options, proxy:undefined}));
        if (this._closing || this.#closed) throw Error('Browser has been closed');
        context._parentBrowser = this;
        this._contexts.add(context);
        context._closeIsolated = () => {
          this._contexts.delete(context);
          this.#isolated.delete(child);
          return child.close();
        };
        if (defaults?.actionTimeout !== undefined) context.setDefaultTimeout(defaults.actionTimeout);
        if (defaults?.navigationTimeout !== undefined) context.setDefaultNavigationTimeout(defaults.navigationTimeout);
        this._emit('context', context);
        return context;
      } catch (error) {
        this.#isolated.delete(child);
        await child.close().catch(() => {});
        throw error;
      }
    }
    if (options.recordVideo) await this._ensureVideos();
    if (options.clientCertificates?.length && this._driver.engine === 'webkit' && process.platform === 'darwin')
      throw Error('WebKit on macOS can bypass the client certificate proxy. Use Chromium or Firefox.');
    if (options.clientCertificates?.length && (this._remote || this._shared))
      throw Error('Client certificates require a local, unshared browser');
    const certificates = options.clientCertificates !== undefined
      ? await (await import('./client-certificates.js')).openCertificateProxy(options, this._proxy)
      : undefined;
    try { return await this.#openContext(owned, options, defaults, certificates, reused, withPage, workerFixture); }
    catch (error) {
      certificates?.close();
      throw error;
    }
  }

  async #openContext(owned, options, defaults, certificates, reused, withPage, workerFixture) {
    const {settings, credentials, headers, apply} = contextSettings(this, options, this._downloadsPath, this._recordVideo, this._downloadsFlat, certificates);
    if (certificates) settings.proxy = certificates.settings(this._driver.engine);
    if ((workerFixture || reused) && !certificates && !this._remote && !this._shared)
      settings.prefetchTabs = hooks.testsAhead ?? 1;
    const value = Object.values(settings).some(value => value !== undefined) ? JSON.stringify(settings) : '';
    const plain = !credentials && !headers?.length &&
      options.storageState === undefined && options.permissions === undefined &&
      options.geolocation === undefined && options.javaScriptEnabled !== false &&
      options.bypassCSP === undefined && !options.offline && options.serviceWorkers !== 'block' &&
      process.env.PWDEBUG !== 'console' && process.env.BLOOD_UPSTREAM_REFERENCE !== '1' &&
      !options.recordVideo && !certificates && !options.proxy && !this._proxy && !this._shared && !this._remote;
    const canCombine = withPage && !reused && plain;
    let id, initialPageId;
    if (canCombine) {
      const created = JSON.parse(await this._driver.send('newContextAndPage', {value}));
      id = created.context;
      initialPageId = created.page;
    } else {
      if (reused) {
        const next = JSON.parse(await this._driver.send('context.reset', {context:reused.id, value:JSON.stringify({settings, origins:reused.origins, page:plain})}));
        id = next.context;
        initialPageId = next.page;
        // A page of the previous test may still run, so its context cannot be reused.
        if (!id) await this._driver.send('closeContext', {context:reused.id});
      }
      id ||= await this._driver.send('newContext', {value});
    }
    const context = apply(new BrowserContext(this, id, owned));
    try {
      if (defaults?.actionTimeout !== undefined) context.setDefaultTimeout(defaults.actionTimeout);
      if (defaults?.navigationTimeout !== undefined) context.setDefaultNavigationTimeout(defaults.navigationTimeout);
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') await options.__testHookBeforeSetStorageState?.();
      if (credentials) await this._driver.send('setHTTPCredentials', {context:id, value:credentials});
      const initial = [...(headers ?? []), ...context._proxyLogin];
      if (initial.length) await this._driver.send('setContextHeaders', {context:id, value:JSON.stringify(initial)});
      await initializeStorage(context, options, (method, value) => this._driver.send(method, { context: id, value }));
      if (options.offline) await this._driver.send('setOffline', {context:id, value:'true'});
      this._contexts.add(context);
      // Install before any pages or popups exist. The constructor check also
      // handles opaque frames where reading navigator.serviceWorker throws.
      if (options.serviceWorkers === 'block') await context.addInitScript(() => {
        if (typeof ServiceWorkerContainer === 'undefined') return;
        ServiceWorkerContainer.prototype.register = async function() {
          console.warn('Service Worker registration blocked by Playwright');
        };
      });
      if (process.env.PWDEBUG === 'console') await context.addInitScript(await consoleHelpers(this._driver));
      this._emit('context', context);
      if (initialPageId) {
        const page = context._addPage(initialPageId, null, false);
        await context._preparePage(page);
        context._precreatedPage = page;
      }
      return context;
    } catch (error) {
      for (const page of context._pages) page._beginClose();
      await this._driver.send('closeContext', { context: id }).catch(() => {});
      // An announced context can already have a page, listeners and routes.
      if (!context.isClosed()) {
        context._discarded = true;
        context._didClose();
      } else if (context._video) this._driver.videos.release(context._video);
      throw error;
    }
  }

  // The context of the last test. The driver returns this one or another for the
  // next test, always without pages, cookies, storage or permissions.
  #reusable;
  async _newWorkerContextForReuse(options = {}) {
    const merged = {...this.#defaults()?.options, ...options};
    // A client certificate proxy belongs to one context lifetime. Never
    // retain key material in the reuse key or reset a context onto a closed port.
    const key = merged.clientCertificates?.length ? Symbol('certificate context') : reuseKey(merged);
    const held = this.#reusable;
    this.#reusable = undefined;
    const usable = held && held.key === key && !held.context._discarded && this._driver.engine === 'chromium';
    const context = await this._driver.run(async () => {
      if (held && !usable && !held.context._discarded) await this._driver.send('closeContext', {context:held.id});
      let context;
      if (usable) try {
        context = await this.#createContext(false, options, {id:held.id, origins:storageOrigins(held.context)});
        if (!context._pages.size) await context._createPage();
        return context;
      } catch (error) {
        await this._driver.send('closeContext', {context:context?._id ?? held.id}).catch(() => {});
        if (context) context._discarded = true;
        context?._didClose();
        // The renderer of the previous test can crash until the new page is ready.
        if (!/Page crashed$/.test(error.message)) throw error;
      }
      return this.#createContext(false, options, undefined, false, true);
    });
    await Promise.all(context.pages().map(page => page._bindingSetup));
    context._reused = true;
    this.#reusable = {key, id:context._id, context};
    return context;
  }
  // End the test's view of the context without giving up the context itself.
  async _releaseReusedContext(reason) {
    const {context} = this.#reusable ?? {};
    if (!context || context.isClosed()) return;
    await context._stopTestCapture?.();
    context._closeReason ??= reason;
    context.request._abort(reason);
    const failure = await saveHars(context);
    if (context._recorder) await context._recorder.stop({keepAppRef:true});
    for (const page of context._pages) page._beginClose();
    await this._driver.run(async () => {
      if (context.isClosed()) return;
      for (const page of context._pages) await this._driver.send('closePage', {context:context._id, page:page._id, value:'silent'}).catch(() => {});
      context._didClose();
    });
    if (failure) throw failure;
  }

  // Only the context fixture of the test runner passes recordVideo separately.
  async newContext(options, recordVideo, withPage = false) {
    const defaults = this.#defaults();
    const context = await this._driver.run(() => this.#createContext(false, recordVideo ? {recordVideo, ...options} : options, undefined, withPage));
    if (this._shared) await this._shared.shareContext(context, {...defaults?.options, ...options});
    if (this._remote) await this._driver._doSlowMo();
    // The test fixture manages its own capture. Extra contexts created by
    // tests need a separate trace, including ones they close themselves.
    if (defaults && defaults.options !== options) {
      try { context._stopTestCapture = await defaults.capture(context); }
      catch (error) { await context.close().catch(() => {}); throw error; }
    }
    return context;
  }


  newPage(options) {
    const defaults = this.#defaults();
    const create = async () => {
      const context = await this._driver.run(() => this.#createContext(true, options));
      try {
        // Outside the queue: starting a trace queues its own command.
        context._stopTestCapture = await defaults.capture(context);
        const page = await this._driver.run(() => context._createPage());
        await page._bindingSetup;
        return page;
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    };
    if (defaults) return create();
    if (this._shared) return (async () => {
      const context = await this._driver.run(() => this.#createContext(true, options));
      await this._shared.shareContext(context, options);
      try {
        const page = await this._driver.run(() => context._createPage());
        await page._bindingSetup;
        return page;
      } catch (error) { await context.close().catch(() => {}); throw error; }
    })();
    return this._driver.run(async () => {
      const context = await this.#createContext(true, options);
      try {
        if (context._parentBrowser) return await context._driver.run(() => context._createPage());
        return await context._createPage();
      } catch (error) {
        await context._close().catch(() => {});
        throw error;
      }
    }).then(async page => {
      try { await page._bindingSetup; }
      catch (error) { await page.close().catch(() => {}); throw error; }
      return page;
    });
  }

  newBrowserCDPSession() { return attachBrowser(this._driver); }
  get _instrumentation() { return this.#type._instrumentation; }
  _newContextForReuse(options = {}) { return newContextForReuse(this, options); }
  _disconnectFromReusedContext(reason) { return disconnectFromReusedContext(this, reason); }
  async bind(title, options) { return (await import('./browser-server.js')).bind(this, title, options); }
  async unbind() { return (await import('./browser-server.js')).unbind(this); }
  [Symbol.asyncDispose]() { return this.close(); }
  [Symbol.dispose]() { void this.close().catch(() => {}); }

  #tracePath;
  async startTracing(page, {path, screenshots = false, categories} = {}) {
    if (page != null && (!(page instanceof Page) || page._driver !== this._driver))
      throw TypeError('Expected a page owned by this browser');
    if (path !== undefined && (typeof path !== 'string' || !path)) throw TypeError('Expected a non-empty path');
    if (typeof screenshots !== 'boolean') throw TypeError('Expected screenshots to be a boolean');
    if (categories !== undefined && (!Array.isArray(categories) || !Array.from(categories).every(c => typeof c === 'string')))
      throw TypeError('Expected categories to be an array of strings');
    const output = path && resolve(path);
    const value = JSON.stringify({screenshots, categories});
    await this._driver.run(async () => {
      if (page?.isClosed()) throw Error('Trace page was closed');
      await this._driver.send('browser.startTracing', {context:page?._context._id, page:page?._id, value});
      this.#tracePath = output;
    });
  }

  async stopTracing() {
    const {path, chunks} = await this._driver.run(async () => {
      const path = this.#tracePath;
      this.#tracePath = undefined;
      return {path, chunks:JSON.parse(await this._driver.send('browser.stopTracing'))};
    });
    const data = Buffer.concat(chunks.map(part => Buffer.from(part.slice(1), part[0] === 'b' ? 'base64' : 'utf8')));
    if (path) {
      await mkdir(dirname(path), {recursive:true});
      await writeFile(path, data, {mode:0o600});
    }
    return data;
  }

  close() {
    if (!this._closing && this._localReuse) rememberReuseShape(this);
    if (this._remote) return this.#leave();
    return this.#close();
  }
  // The pages can outlive this connection. Do not leave work behind in them.
  async #leave() {
    if (this._shared && !this.#closed && !this._closing)
      await Promise.race([Promise.allSettled([...this._contexts].flatMap(context => [...context._pages]).map(page => page._cancelWaits())),
        new Promise(resolve => setTimeout(resolve, 1000).unref())]);
    if (this._shared && !this.#closed && !this._closing) await this._shared.leave();
    await this.#close();
    await this._ended;
  }
  #close() {
    this._closing = true;
    for (const context of this._contexts) for (const page of context._pages) page._beginClose();
    const videos = this._driver.videos?.close();
    const closed = videos ? this._driver.close().finally(() => videos) : this._driver.close();
    const done = this._releaseSession ? closed.finally(this._releaseSession) : closed;
    if (!this.#isolated.size) return done;
    return Promise.all([done, ...Array.from(this.#isolated, child => child.close())]).then(() => {});
  }
}

// Most sessions never record. Load the recorder on first use.
async function recorderFor(context) { return (await import('./recorder/index.js')).Recorder.for(context); }

class BrowserContext {
  _pages = new Set();

  constructor(browser, id, owned) {
    installEvents(this, name => {
      for (const page of this._pages) page._listen(name);
      if (name === 'serviceworker' || name === 'console') this._serviceWorkers?.listen();
    });
    this._browser = browser;
    this._driver = browser._driver;
    this._id = id;
    this._guid = 'browser-context@' + id;
    this._owned = owned;
    this.request = browserRequests(this);
    this.clock = new Clock(this);
    installContextBindings(this);
    installRoutes(this);
    installHar(this);
    installWebSocketRoutes(this);
    this._driver.contexts.set(id, this);
    this._serviceWorkers = installServiceWorkers(this,
      (method, selector, value) => this._driver.run(() => this._driver.send(method, {context: this._id, selector, value})),
      installEvents,
      {onListen: () => { for (const page of this._pages) page._listen(); }});
    for (const install of [installStorage, installTracing]) install(this, (method, value) => this._driver.contextCommand(this, method, value, () => {
      if (this.isClosed()) throw Error('Target page, context or browser has been closed (Context is closed)');
      return this._driver.send(method, {context:this._id, value});
    }));
    this.credentials = createCredentials(this);
    installTraceCoverage(this);
    installHarTracing(this);
    installDebugger(this);
  }

  browser() { return this._parentBrowser ?? this._browser; }
  [Symbol.asyncDispose]() { return this.close(); }
  [Symbol.dispose]() { void this.close().catch(() => {}); }
  // Manifest V2 background pages were removed in Chromium.
  backgroundPages() { return []; }
  pages() { return [...this._pages].filter(page => !page._pendingPage); }
  setDefaultTimeout(value) { this._timeout = checkedTimeout(value); }
  setDefaultNavigationTimeout(value) { this._navigationTimeout = value === undefined ? undefined : checkedTimeout(value); }
  async setHTTPCredentials(input) {
    const value = httpCredentials(input);
    await this._driver.run(async () => {
      if (this.isClosed()) throw Error('Context is closed');
      await this._driver.send('setHTTPCredentials', {context:this._id, value});
      this._httpCredentials = input ?? undefined;
    });
  }
  async setExtraHTTPHeaders(headers) {
    const next = headerList(headers);
    return this._driver.run(async () => {
      if (this.isClosed()) throw Error('Context is closed');
      await this._driver.send('setContextHeaders', {context:this._id, value:JSON.stringify([...next, ...this._proxyLogin])});
      if (this._driver.engine === 'chromium') this._watchTargets = true;
      for (const page of this._pages) {
        if (this._watchTargets) page._listen();
        if (this._driver.engine !== 'firefox') await page._applyHeaders(next);
      }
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

  async newCDPSession(target) {
    if (target instanceof Page) return attachPage(target);
    if (!(target instanceof Frame)) throw Error('page: expected Page or Frame');
    if (target.isDetached()) throw Error('Frame has been detached.');
    return attachPage(target._page, target._parent ? target._id : '');
  }

  newPage({background = false} = {}) {
    return this._driver.run(() => {
      if (typeof background !== 'boolean') throw TypeError('background must be a boolean');
      if (this._owned)
        throw new Error('Please use browser.newContext() to create multiple pages');
      return this._createPage(false, background);
    }).then(async page => {
      try { await page._bindingSetup; }
      catch (error) { await page.close().catch(() => {}); throw error; }
      return page;
    });
  }

  async _createPage(pending = false, background = false) {
    if (this.isClosed())
      throw new Error('Context is closed');
    if (this._video) this._browser.browserType()._videoEncoder?.validate('browserContext.newPage');
    const id = await this._driver.send('newPage', {context:this._id, value:background ? 'background' : ''});
    const page = this._addPage(id, null, pending);
    await this._preparePage(page);
    return page;
  }

  async _preparePage(page) {
    if (this._routes.length) await page._syncRoutes();
    // The certificate proxy checks servers. The browser only sees its local certificate.
    if (this._ignoreHTTPSErrors || this._certificates) await this._driver.send('network.ignoreHTTPSErrors',{context:this._id,page:page._id});
    if ((this._headers || this._proxyLogin.length) && this._driver.engine !== 'firefox') await page._applyHeaders(this._headers);
  }

  _addPage(id, opener = null, pending = false, viewport = this._viewport) {
    const page = new Page(this, id, opener, viewport);
    this._pages.add(page);
    // A service worker can outlive its last page. Hand polling back to the
    // context without installing a user-removable pageclose listener.
    const closed = page._closed;
    page._closed = () => {
      closed();
      this._serviceWorkers.listen();
    };
    if (this._hars) observeHarPage(page);
    // Keep draining the new target until its first document arrives even
    // when the caller only inspects context.pages() and has no listeners.
    if (pending || this._watchTargets || this._serviceWorkers.active()) page._listen();
    if (pending && this._routes.length) {
      page._routing = {context:true,page:false};
      page._refreshRoutes();
    }
    page._popup = pending;
    page._pendingPage = pending;
    const announce = () => {
      if (pending && !page._pendingPage) return;
      page._pendingPage = false;
      this._emit('page',page);
      for (const name of this._eventNames()) page._listen(name);
      if (opener && !opener.isClosed()) opener._emit('popup',page);
      for (const data of page._earlyBindings ?? []) {
        if (!page._closing && !page.isClosed()) page._bindingDispatch = page._takeBindingCalls(data);
      }
      page._earlyBindings = undefined;
    };
    page._publish = () => {
      if (!page._publish) return;
      page._publish = undefined;
      const setup = [this._setupBindings(page), page._setupWebSocketRoutes()].filter(Boolean);
      if (setup.length) {
        page._bindingSetup = Promise.all(setup).then(announce);
        page._bindingSetup.catch(error => {
          if (pending && page.isClosed() && !this.isClosed()) announce();
          else (opener || page)._eventFailure = error;
        });
      } else announce();
    };
    if (this._video) page._video = this._driver.videos.of(id);
    if (page._video) page._guid = page._video._name;
    if (!pending) page._publish();
    return page;
  }

  close(options) {
    if (this._captureClosing) return this._captureClosing;
    if (this._stopTestCapture) {
      const stop = this._stopTestCapture;
      this._stopTestCapture = undefined;
      this._captureClosing = stop().finally(() => this._closeAfterCapture(options));
      return this._captureClosing;
    }
    return this._closeAfterCapture(options);
  }
  _closeAfterCapture(options) {
    if (!this.isClosed()) this._closeReason ??= options?.reason;
    this.request._abort(this._closeReason ?? 'Request context disposed.');
    if (this.isClosed()) return Promise.resolve();
    if (!this._instrumentedClose && !this._browser._instrumentation?._hasListener('runBeforeCloseBrowserContext'))
      return this.#saveAndStop();
    // Listeners may still use the page and finish a trace. Do not hold the driver queue.
    if (!this._instrumentedClose) {
      this._instrumentedClose = Promise.resolve()
        .then(() => this._browser._instrumentation?.runBeforeCloseBrowserContext(this))
        .finally(() => this.#saveAndStop());
    }
    return this._instrumentedClose;
  }
  #saveAndStop() {
    const saved = saveHars(this);
    if (!saved) return this.#stop();
    return saved.then(error => this.#stop().then(() => { if (error) throw error; }));
  }
  #stop() {
    if (this._recorder) return this._recorder.stop({keepAppRef:true}).then(() => this.#close());
    return this.#close();
  }
  #close() {
    for (const page of this._pages) page._beginClose();
    // The default context lives as long as its browser or the connection.
    if (this._default) return this.isClosed() ? Promise.resolve() : this._browser.close();
    // Finish the files first, without holding up commands of other contexts.
    // Closing an isolated browser queues a second command on this driver.
    // Wait for that command only after releasing the context command.
    const close = () => this._driver.run(() => this._close()).then(() => this._isolatedClosed);
    return this._video ? this._driver.videos.finish(this._video).then(close) : close();
  }

  async _startRecording(options, log) { await (await recorderFor(this)).startRecording(options, log); }
  async _stopRecording() { await this._recorder?.stopRecording(); }
  async _showRecorder(options) { await (await recorderFor(this)).show(options); }
  _wrapApiCall(fn, options) { return this.debugger._wrapApiCall(fn, options); }

  async _close() {
    if (this.isClosed())
      return;
    await this._driver.send('closeContext', { context: this._id });
    this._discarded = true;
    this._didClose();
  }

  _didClose() {
    if (this.isClosed()) return;
    this._browser._contexts.delete(this);
    if (this._closeIsolated) {
      this._isolatedClosed = this._closeIsolated();
      this._isolatedClosed.catch(() => {});
    }
    this._certificates?.close();
    if (this._video) this._driver.videos.release(this._video);
    // Release response bodies even if user code removed all close listeners.
    this.request.dispose().catch(() => {});
    for (const page of this._pages) {
      this._pages.delete(page);
      page._closed();
      this._driver.routes.delete(page._id);
      this._driver.pages.delete(page._id);
    }
    this.tracing?._dispose();
    this.debugger?._dispose();
    this._serviceWorkers?.close();
    this._driver.contexts.delete(this._id);
    this._emit('close',this);
  }
}

// Frames, locators and handles forward their actions to Page. dblclick
// and setChecked already delegate to click and check/uncheck respectively.
const pacedActions = [
  'blur', 'check', 'click', 'dispatchEvent', 'fill', 'focus', 'goto', 'hover', 'press',
  'selectOption', 'setInputFiles', 'tap', 'type', 'uncheck', '_drop', 'selectText',
  'scrollIntoViewIfNeeded', 'goBack', 'goForward', 'reload',
];
function installActionDelay(page) {
  const driver = page._driver;
  if (!driver.slowMo && !fixtureBrowsers) return;
  for (const name of pacedActions) {
    const action = page[name];
    Object.defineProperty(page, name, {configurable:true, writable:true, value:async function(...args) {
      let aborted = false;
      try { return await action.apply(this, args); }
      catch (error) { aborted = error?.name === 'AbortError'; throw error; }
      finally { if (!aborted) await driver._doSlowMo(this); }
    }});
  }
}

// Keep the formatter outside the page constructor. The driver survives
// context teardown and must not keep the last page alive through a closure.
const referenceFormatter = {_channel:{asLocatorDescription:async ({selector, sdkLanguage}) => {
  const {locatorDescription} = await import('./recorder/locators.js');
  return {description:locatorDescription(sdkLanguage, selector)};
}}};
function referenceLocalUtils() { return referenceFormatter; }

// A retained Page facade can outlive its protocol session. Release the
// session and its selector cache as soon as the target closes.
class PageChannel {
  #engines = '[]';
  #testId = 'data-testid';
  constructor(driver, context, page) {
    this.driver = driver;
    this.context = context;
    this.page = page;
  }
  send(method, selector, value) {
    return this.driver.send(method, {context:this.context, page:this.page, selector, value});
  }
  syncSelectors() {
    const custom = JSON.stringify(customEngines());
    const testId = testIdAttribute();
    if (custom === this.#engines && testId === this.#testId) return;
    return this.send('selectorEngines', testId, custom).then(() => {
      this.#testId = testId;
      this.#engines = custom;
    });
  }
}

// Shared by every page of the reference driver. A closure allocated in the
// Page constructor would retain the first page even after context.close().
function referenceImplementation(object) { return object; }

class Page extends Queries {
  constructor(context, id, opener, viewport) {
    super();
    this._context = context;
    if (fixtureBrowsers) this.attribution = {browser:context.browser()};
    this.request = context.request;
    this.clock = context.clock;
    this.screencast = new Screencast(this);
    this._opener = opener;
    this._navigations = 0;
    this._generation = 0;
    this._loadStates = new Set(['domcontentloaded', 'load']);
    this._driver = context._driver;
    this._id = id;
    this._sessionChannel = new PageChannel(this._driver, context._id, id);
    this._driver.pages.set(id, this);
    const request = this.#request.bind(this);
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      this._connection = this._driver;
      this._connection.localUtils = referenceLocalUtils;
      // The reference fixtures use the same Page object on both sides.
      this._connection.toImpl ??= referenceImplementation;
      // The pinned crash fixture uses this private inspector entry point on
      // Firefox and WebKit. It accepts no arbitrary protocol method or args.
      const _contextIdToContext = new Map();
      const _client = {send:async (method, params) => {
        if (method !== 'Emulation.setFocusEmulationEnabled' || typeof params?.enabled !== 'boolean')
          throw Error('Unsupported inspector command');
        return request('page.testFocusEmulation', '', JSON.stringify(params.enabled));
      }};
      this.delegate = {_contextIdToContext, _mainFrameSession:{_contextIdToContext, _client}, _session:{send:async method => {
        if (method !== 'Page.crash') throw Error('Unsupported inspector command');
        return request('page.testCrash');
      }}};
    }
    installHandles(this, request);
    installPageStorage(this);
    installInput(this, request);
    installCapture(this, request, viewport, context._media);
    installCoverage(this, request);
    installUploads(this, request);
    const {setInputFiles} = this;
    this.setInputFiles = (selector, files, options = {}) => this.#setInputFiles(setInputFiles, selector, files, options);
    installBindings(this);
    installRoutes(this);
    installHar(this);
    installNetwork(this, request);
    installPageEvents(this, request);
    installWebSocketRoutes(this);
    installActionDelay(this);
    logCalls(this, 'page', context._logger);
    installScreencastActions(this);
    installDebuggerPage(this);
  }

  get webmcp() { return this.mainFrame().webmcp; }
  context() { return this._context; }
  [Symbol.asyncDispose]() { return this.close(); }
  [Symbol.dispose]() { void this.close().catch(() => {}); }
  async opener() { return this._opener?.isClosed() ? null : this._opener; }
  isClosed() { return !this._context._pages.has(this); }
  video() { return this._video ?? null; }

  // Retain running commands until they settle and stop queued ones on abort.
  #send(method, selector, value) { return command(method, selector, () => this.#dispatch(method, selector, value)); }
  async #dispatch(method, selector, value) {
    if (this.isClosed()) {
      const closed = new Error(this._closeReason ?? 'Target page, context or browser has been closed');
      if (method !== 'page.poll' && method !== 'page.discard') throw closed;
      // The operation may have finished before the page closed. The driver
      // keeps such a reply until it is collected.
      try { return await this._driver.send(method, {context:this._context._id, page:this._id, value}); }
      catch (error) {
        if (/Unknown or closed page|Target page, context or browser has been closed/.test(error.message) || documentReplaced(error)) throw closed;
        throw error;
      }
    }
    if (this._crashed && method !== 'closePage') throw Error('Page crashed');
    if (this._eventFailure && method !== 'closePage') {
      const error = this._eventFailure;
      this._eventFailure = undefined;
      throw error;
    }
    const channel = this._sessionChannel;
    const sync = channel.syncSelectors();
    if (sync) await sync;
    if (method === 'frameTree') {
      this._framesDirty = false;
      if (this._framePaths.size) value = 'inspectOwners';
    }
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
        await channel.send('handle.adopt', '', JSON.stringify({id,...remote}));
        this._remotes.delete(id);
      }
    }
    if (this._context._scriptsDisabled && this._driver.engine === 'firefox' &&
        ['handle.evaluate', 'handle.locatorEvaluate', 'handle.locatorEvaluateAll'].includes(method)) {
      // Firefox will not schedule a page promise here. Retry only a missing
      // element, before the callback has had any opportunity to run.
      const payload = JSON.parse(value);
      value = JSON.stringify({...payload, synchronous:true});
      if (method === 'handle.locatorEvaluate' && payload.strict !== false) {
        const deadline = performance.now() + payload.timeout;
        for (;;) {
          const result = await channel.send(method, selector, value);
          if (!JSON.parse(result).missing || !(performance.now() < deadline)) return result;
          await delay(Math.min(25, deadline - performance.now()));
        }
      }
    }
    const result = await channel.send(method, selector, value);
    if (this._framesDirty && ((method === 'handle.evaluate' && !result.startsWith('pending:')) || method === 'handle.poll')) {
      this._framesDirty = false;
      await this._driver.send('frameTree', {context:this._context._id, page:this._id,
        value:this._framePaths.size ? 'inspectOwners' : ''});
    }
    return result;
  }

  async #request(method, selector, value) {
    if (this._initialRoute && method !== 'events') await this._initialRoute;
    if (this._opener && !this._generation && this._driver.engine === 'webkit' &&
        (method === 'handle.evaluate' || method === 'handle.evaluateHandle')) {
      // WebKit can announce the popup while its provisional page is still
      // about:blank. Do not execute user code in a world about to be retired.
      if (!this._documentRequest) await this.urlAsync();
      const request = this._documentRequest;
      if (!this._generation && request?._initialPopup)
        await this.#withNavigationTimeout(this.evaluate, {waitUntil:'commit'}, wait =>
          wait(() => !!this._generation || !!request.failure() || !!request._download));
    }
    if (method === 'events') return this._driver.readEvents(this, () => this.#send(method, selector, value));
    try {
      const response = await this._driver.run(() => this.#send(method, selector, value));
      if (method !== 'handle.evaluate') return response;
      const result = await this.#finishTask(response, () => {});
      if (response.startsWith('pending:') && this._framesDirty && !this.isClosed() && !this._crashed)
        await this._refreshDocument();
      return result;
    } catch (error) {
      // A closed driver rejects from its own event. Add the waiting callers.
      if (error instanceof Error) {
        const callers = {}, limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 30;
        Error.captureStackTrace(callers);
        Error.stackTraceLimit = limit;
        error.stack += callers.stack.slice(callers.stack.indexOf('\n'));
      }
      throw error;
    }
  }

  // Never hold Driver.run while waiting for the browser to answer. In
  // particular, a new navigation must be able to interrupt the previous one.
  async #finishTask(result, check) {
    if (!result.startsWith('pending:')) return result;
    const token = result.slice('pending:'.length);
    try {
      while (result.startsWith('pending:')) {
        check();
        result = await this.#request('page.poll', '', token);
      }
      return result;
    } finally {
      if (result.startsWith('pending:')) {
        const discarded = this.#request('page.discard', '', token).catch(() => {});
        // The close may itself wait for this operation.
        if (!this._closing) await discarded;
      }
    }
  }

  async _rawEvaluate(frame, expression, check) {
    const result = await this._driver.run(() => {
      check();
      return this.#send('page.rawEvaluate', frame.parentFrame() ? frame._id : '', expression);
    });
    const raw = await this.#finishTask(result, check);
    check();
    return raw === '' ? undefined : JSON.parse(raw);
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
  async pause(options) {
    // As in Playwright, there is no inspector for a browser on a server.
    if (this._context._browser._remote) return;
    const location = captureLocation();
    hooks.willPause?.(options);
    const dbg = this._context.debugger;
    if (dbg?._hasPausedArming() && !this._context._recorder?.isShowing()) {
      return dbg._runCall({ method: 'pause', title: 'Pause', location, isPauseCall: true, isPausable: true, isAutoWaiting: false }, () => {});
    }
    await (await recorderFor(this._context)).pause(this, options, location);
  }
  _wrapApiCall(fn, options) { return this._context.debugger._wrapApiCall(fn, options); }
  async pickLocator() {
    const token = this._picking = {};
    const recorder = await recorderFor(this._context);
    if (this.isClosed() || this._closing) throw Error('Target page, context or browser has been closed');
    if (this._picking !== token) throw Error('Locator picking was cancelled');
    return recorder.pickLocator(this);
  }
  async cancelPickLocator() {
    this._picking = undefined;
    await this._context._recorder?.cancelPickLocator(this);
  }
  async bringToFront() { await this.#request('bringToFront'); }
  async requestGC() { await this.#request('requestGC'); }
  _enableBindings() { return this.#request('enableBindings'); }
  goto(url, options) {
    url = completeURL(resolveURL(url, this._context._baseURL));
    const navigation = this.#navigate('goto', url, options).catch(error => {
      if (error instanceof Error && /net::ERR_\w+$/.test(error.message)) error.message += ' at ' + url;
      if (error instanceof Error) error.message += '\nCall log:\n  - navigating to "' + url + '", waiting until "' + (options?.waitUntil ?? 'load') + '"';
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
    // A previous load may still be buffered when the command is sent.
    // The marker is emitted in the isolated world just after document.open().
    const marker = this._driver.nextContentMarker();
    let opened = false;
    const write = {};
    (this._contentMarkers ??= new Map()).set(marker, () => {
      this._loadStates.clear();
      this._resetNetworkIdle();
      this._lastContentWrite = write;
      write.generation = this._generation;
      opened = true;
    });
    try {
      await this.#withNavigationTimeout(this.setContent, options, async (wait, check) => {
        const started = await this._driver.run(() => {
          check();
          // A resource of an earlier timed-out document can keep the next
          // document's load event pending forever. Stop it only on replacement.
          const previous = this._lastContentWrite;
          const stop = previous?.expired && previous.generation === this._generation &&
            !this._loadStates.has('load') && !this.mainFrame()._pendingDocument;
          this._loadStates.clear();
          this._resetNetworkIdle();
          return this.#send('setContent', JSON.stringify({marker, stop}), html);
        });
        const result = await this.#finishTask(started, check);
        if (result === 'content') {
          await wait(() => opened || started === 'content');
          if (this.frames().length > 1 || this._framesDirty || /<i?frame\b|<frameset\b|createElement/i.test(html))
            await this._refreshDocument();
          if (this._context._liveSnapshot || this._context.tracing._snapshots)
            await this.#request('page.contentSnapshot', marker);
        }
      });
    } catch (error) {
      if (error instanceof TimeoutError) write.expired = true;
      throw error;
    } finally { this._contentMarkers.delete(marker); }
  }
  async _utilityEvaluate(frame, expression) {
    const started = await this.#request('page.utilityEvaluate', frame.parentFrame() ? frame._id : '', expression);
    const raw = await this.#finishTask(started, () => {
      if (this._closing || this.isClosed()) throw Error('Target page, context or browser has been closed');
      if (frame.isDetached()) throw Error('Frame was detached');
    });
    return raw === '' ? undefined : JSON.parse(raw);
  }
  reload(options) { return this.#navigate('reload', '', options); }
  goBack(options) { return this.#navigate('goBack', '', options); }
  goForward(options) { return this.#navigate('goForward', '', options); }

  // HAR replay restarts a redirected navigation at its final URL, so that the
  // document and the session history use it. The first request is cancelled.
  _redirectNavigation(request, url) {
    const redirect = this._redirect = request._redirect = {request, done:false};
    const generation = this._generation, aborted = this._navigationAborted;
    redirect.promise = this._driver.outsideRoute(async () => {
      // WebKit reports only the navigation if it had started another process.
      while (!request.failure() && this._navigationAborted === aborted) await this.#request('events');
      // Another navigation has replaced the document in the meantime.
      if (this._generation !== generation) return null;
      const {referer} = request.headers();
      if (request._main) return this.#navigate('goto', url, {waitUntil:'commit', timeout:0, referer});
      const end = performance.now() + 5000;
      while (this._networkFrames.has(request._frameId)) {
        try { return await this._navigateChild(request._frameId, url, referer); }
        catch (error) {
          // The cancelled frame can be between two execution contexts.
          if (!/Frame was detached/.test(error.message) || performance.now() > end) throw error;
          await this.#request('events');
        }
      }
    }).catch(error => { redirect.error = error; }).finally(() => {
      // The final load event can arrive while a HAR redirect is still
      // waiting for its commit. Its completion is itself a state change.
      redirect.done = true;
      this._driver._notifyEvent?.();
    });
  }
  #followRedirect(run) {
    const before = this._redirect;
    return (wait, check) => run(wait, check).catch(async error => {
      const redirect = this._redirect;
      if (!redirect || redirect === before || !redirect.request._main) throw error;
      const response = await redirect.promise;
      if (redirect.error) throw redirect.error;
      await wait(() => true);
      return response;
    });
  }

  // Snapshot at command dispatch, before any interleaved protocol events.
  // Never occupy the serialized driver queue while waiting for load.
  async #navigate(method, value, options) {
    if (method === 'goto' && typeof value === 'string' && /^\s*(?:view-source:)?(?:chrome|edge):/i.test(value))
      await checkWebUI(this, value);
    const call = {};
    const traced = () => this._navigationCall === call && (this._context._liveSnapshot || this._context.tracing._recording);
    return this.#withNavigationTimeout(this[method], options, this.#followRedirect(async (wait, check) => {
      let generation, navigations, previous, aborted, previousDownload, committedRequest;
      const started = await this._driver.run(() => {
        check();
        generation = this._generation;
        navigations = this._navigations;
        previous = this._documentRequest;
        aborted = this._navigationAborted;
        previousDownload = this._downloadRequest;
        const referer = method === 'goto' ? navigationReferer(this, options?.referer) : '';
        this._navigationCall = call;
        return this.#send(method, referer, value);
      });
      const result = await this.#finishTask(started, check);
      if (result === 'empty') {
        if (traced()) await this.#request('page.navigationSnapshot');
        return null;
      }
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
          const failed = error !== aborted && loader && (error.navigationId ?? error.loaderId) === loader;
          const request = this._documentRequest;
          const failure = request !== previous && request?.failure();
          if (loader && this._driver.engine === 'webkit' && this._pendingNavigation?.replaces === loader &&
              (failed || failure)) return false;
          if (loader && this._generation !== generation && this._loader !== loader) {
            // Chromium can commit the previous request's error document after
            // the next request has started. Its load cannot satisfy this goto.
            if (previous?.failure() && this._loader === previous._loader && !failed) return false;
            // Firefox gives the error document its own navigation id.
            if (this._driver.engine === 'firefox' && previous?.failure() && !failed && this._generation === generation + 1 &&
                this.url().split('#')[0] === previous.url().split('#')[0]) return false;
            throw Error('Navigation to "' + value + '" is interrupted by another navigation to "' + this.url() + '"');
          }
          if (failure && (!loader || !request._loader || request._loader === loader))
            throw Error(method + ': Navigation failed: ' + failure.errorText);
          if (failed) throw Error(method + ': Navigation failed: ' + (error.errorText ?? error.error));
          // A pushState during reload cannot commit the replacement document.
          committed = loader ? this._loader === loader && this._generation !== generation :
            method === 'reload' ? this._generation !== generation : this._navigations !== navigations;
          if (committed && this._generation !== generation && this._documentRequest !== previous)
            committedRequest = this._documentRequest;
          return committed;
        });
        check();
        // A single loaded HTTP document already has an authoritative URL
        // and frame id. Keep the inspector query for child frames, reloads,
        // history traversal, client redirects and provisional replacements.
        const address = this.url();
        if (method === 'goto' && loader && this._loader === loader &&
            this._generation === generation + 1 && this._navigations === navigations + 1 &&
            this._loadStates.has('load') && !this._pendingNavigation &&
            committedRequest?._main && committedRequest._loader === loader && committedRequest._frameId &&
            committedRequest === this._documentRequest && /^https?:/.test(address) && address === committedRequest.url() &&
            !this._framesDirty && !this._children?.length && !this._framePaths.size) {
          this._document({url:address, main:committedRequest._frameId, groups:[]});
        } else if ((options?.waitUntil === 'commit' && !this._loadStates.has('load')) || this._dialog) {
          // A modal opened by the document can block frame inspection.
          // The commit already supplied the URL. Resolve the tree on demand.
          this._framesDirty = true;
        } else await this._refreshDocument();
      } else if (this._documentRequest !== previous) {
        // Older line-protocol drivers return a completed URL directly.
        committedRequest = this._documentRequest;
      }
      if (traced()) await this.#request('page.navigationSnapshot');
      return committedRequest?.existingResponse() ?? null;
    })).catch(error => {
      // A blocked page must not delay the error of the navigation.
      if (traced() && !this.isClosed()) this.#request('page.navigationSnapshot', '', error.message).catch(() => {});
      throw error;
    });
  }
  async _applyHeaders(contextHeaders = this._context._headers, pageHeaders = this._headers) {
    if (this._driver.engine === 'firefox') contextHeaders = [];
    const merged = new Map();
    for (const field of [...(contextHeaders || []), ...this._context._proxyLogin, ...(pageHeaders || [])]) merged.set(field.name.toLowerCase(), field);
    await this.#send('network.headers', '', JSON.stringify([...merged.values()]));
  }
  async setExtraHTTPHeaders(headers) {
    const next = headerList(headers);
    return this._driver.run(async () => {
      await this._applyHeaders(this._context._headers,next);
      this._headers = next;
    });
  }
  async addInitScript(fn, arg, options, initial = false, contextKey = '') {
    if (options?.exposeFunctions) return this._callbackScript(fn, arg, initial);
    let source;
    if (typeof fn === 'function') source = '(' + fn + ')(' + (JSON.stringify(arg) ?? 'undefined') + ')';
    else if (typeof fn === 'string') source = fn;
    else if (fn?.path) source = await (await import('node:fs/promises')).readFile(fn.path, 'utf8');
    else source = fn?.content;
    if (typeof source !== 'string') throw TypeError('Either path or content property must be present');
    const result = await this.#request('initScript', contextKey, source);
    const inherited = result.startsWith('inherited:');
    const id = inherited ? result.slice('inherited:'.length) : result;
    let disposed = false;
    const dispose = async () => {
      if (!id || disposed || this.isClosed()) return;
      await this.#request('removeInitScript', '', id);
      disposed = true;
    };
    if (initial && !inherited) {
      try { await this.evaluate(source); }
      catch (error) {
        // The document that replaced this one runs the registered script itself.
        if (!documentReplaced(error)) { await dispose().catch(() => {}); throw error; }
      }
    }
    return {dispose,[Symbol.asyncDispose]:dispose};
  }
  title() { return this.#request('title'); }
  urlAsync() { return this.#request('url'); }
  async content(options) {
    try {
      return await (options?.includeShadow ? this._frameContent(this.mainFrame(), true) : this.#request('content'));
    } catch (error) {
      if (/context was destroyed|cannot find context|target navigated|missing injected script|documentElement.*null|null.*outerHTML/i.test(error.message))
        throw Error('Unable to retrieve content because the page is navigating and changing the content.', {cause:error});
      throw error;
    }
  }
  // Native waits hold the driver until they finish. Wait here for a match, so
  // that another call can add the element and a cancellation leaves none behind.
  async #waitForMatch(selector, options) {
    if (typeof selector !== 'string') throw TypeError('Expected string selector');
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const end = timeout ? performance.now() + timeout : Infinity;
    for (;;) {
      try { if (await this.count(selector)) return end; }
      catch (error) {
        if (this._closing || !(/waiting for |while resolving a frame/.test(error.message) || documentReplaced(error))) throw error;
      }
      const left = end - performance.now();
      if (left <= 0) throw new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting for ' + this.locator(selector));
      await pause(Math.min(15, left));
    }
  }
  async #setInputFiles(upload, selector, files, options) {
    return abortable(options.signal, async () => {
      normalizeUploadPayload(files, {timeout:options.timeout});
      const end = await this.#waitForMatch(selector, options);
      const left = end === Infinity ? 0 : Math.max(1, Math.ceil(end - performance.now()));
      return upload(selector, files, {...options, timeout:left});
    }, selector);
  }
  // Typing nothing focuses the target like the native keyboard actions do.
  async #focusForKeys(selector) { await this.#request('type', selector, JSON.stringify({text:'', delay:0})); }
  #holdKeys(keys, delay) {
    return settled(async () => {
      const held = [];
      try {
        for (const key of keys) {
          await this.#request('input.keyboard.down', '', JSON.stringify({key}));
          held.unshift(key);
        }
        await pause(delay);
      } finally {
        for (const key of held) await this.#request('input.keyboard.up', '', JSON.stringify({key}));
      }
    });
  }
  async press(selector, key, options = {}) {
    if (typeof key !== 'string') throw TypeError('Expected a key');
    await this.#waitForMatch(selector, options);
    if (options.signal) {
      await this.#focusForKeys(selector);
      if (options.delay) await this.#holdKeys(splitKeys(key), options.delay);
      else await this.#request('input.keyboard.press', '', JSON.stringify({key}));
      return;
    }
    if (options.delay) await this.#request('pressDelayed',selector,JSON.stringify({text:key, delay:options.delay}));
    else await this.#request('press',selector,key);
  }
  async type(selector, text, {delay=0, ...options} = {}) {
    if (typeof text !== 'string') throw TypeError('Expected text');
    await this.#waitForMatch(selector, options);
    if (options.signal) {
      await this.#focusForKeys(selector);
      for (const char of text) {
        if (!delay) { await this.#request('input.keyboard.type', '', JSON.stringify({text:char})); continue; }
        try { await this.#holdKeys([char], delay); }
        catch (error) {
          if (!error.message.includes('Unknown key')) throw error;
          await pause(delay);
          await this.#request('input.keyboard.insertText', '', JSON.stringify({text:char}));
        }
      }
      return;
    }
    await this.#request('type',selector,JSON.stringify({text,delay}));
  }
  _navigateChild(id, url, referer) {
    const header = navigationReferer(this, referer);
    return header ? this.#request('frame.gotoWithReferer', id, JSON.stringify({url, referer:header})) :
      this.#request('frame.goto', id, url);
  }
  async dblclick(selector, options = {}) {
    await this.click(selector, {...options, clickCount:2, noWaitAfter:true});
  }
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
      await pause(timeout ? Math.min(15, remaining) : 15);
    }
  }
  #nextAction = 0;
  async #action(method, selector, options, timeout, end, frame, drag) {
    const pointer = method !== 'focus' && method !== 'blur';
    const payload = pointer ? {...pointerOptions(options, method), ...drag} : {};
    if (method === 'click' && options.strict === undefined) payload.strict = this._context._strictSelectors;
    if (method === 'click' && options.modifiers !== undefined) {
      if (!Array.isArray(options.modifiers)) throw TypeError('Expected an array of click modifiers');
      payload.modifiers = options.modifiers;
    }
    const progress = actionProgress(method, selector, options, timeout, end);
    const {__testHookBeforeStable, __testHookAfterStable, __testHookBeforeHitTarget,
      __testHookBeforePointerAction, __testHookAfterPointerAction} = options;
    const prepare = (pointer && options.signal) || __testHookAfterStable || __testHookBeforeHitTarget || __testHookBeforePointerAction;
    // During a native drag WebKit can delay animation frames. Avoid repeating
    // a delivered mouse move while waiting for the two stability samples.
    const interval = method === 'hover' ? 500 : 100;
    const log = [];
    let attempt = 0;
    const failure = (log, reason) => actionFailure(timeout, selector, log, reason);
    let before;
    const dispatch = async params => {
      if (this._initialRoute) await this._initialRoute;
      return this._driver.run(() => {
        // The driver may have been occupied by another command until now.
        progress.check();
        const remaining = timeout ? Math.max(1, Math.ceil(end - performance.now())) : 0;
        const slice = timeout ? Math.min(interval, remaining) : interval;
        if (process.env.BLOOD_CLICK_ACK === '1' && ['click', 'check', 'uncheck'].includes(method) && !frame &&
            !params.force && !params.trial && !params.resume && !params.modifiers &&
            (params.button ?? 'left') === 'left' && (params.clickCount ?? 1) === 1)
          params = {...params, receipt:randomUUID()};
        const value = Object.keys(params).length ? JSON.stringify({...params, timeout:slice, remaining}) : slice === 100 ? '' : String(slice);
        before = {request:this._documentRequest, pending:this._pendingNavigation};
        return this.#send(method, selector, value).catch(error => {
          if (error.message === method + ': Pointer action timed out') throw progress.expired();
          throw error;
        });
      });
    };
    for (;;) {
      progress.check();
      const retryInClient = !options.force && !drag && this._locatorHandlers?.size &&
        await runLocatorHandlers(this, end, failure, {log, signal:options.signal});
      if (retryInClient) payload.clientAttempt = ++attempt;
      else delete payload.clientAttempt;
      if (__testHookBeforeStable) {
        const generation = this._generation;
        await progress.wait(__testHookBeforeStable());
        if (generation !== this._generation) progress.log('element was detached from the DOM, retrying');
      }
      if (frame) {
        if (this._framesDirty) await this._refreshDocument();
        if (frame.isDetached()) throw Error('Frame was detached');
        payload.framePath = frame._path.join('.');
      }
      if (prepare) {
        // Release the driver queue for host callbacks. The renderer retains
        // only a weak reference and rechecks the target before dispatch.
        const id = ++this.#nextAction;
        const retry = await progress.wait(dispatch({...payload, modifiers:undefined, resume:undefined,
          trial:true, prepare:id, deferHitTest:!!__testHookBeforeHitTarget}));
        if (retry) {
          await progress.retry(retry);
          if (retryInClient && performance.now() < end)
            await pause(Math.min(15, end - performance.now()));
          continue;
        }
        if (__testHookAfterStable) await progress.wait(__testHookAfterStable());
        if (__testHookBeforeHitTarget && !payload.force) await progress.wait(__testHookBeforeHitTarget());
        if (__testHookBeforePointerAction) await progress.wait(__testHookBeforePointerAction());
        payload.resume = id;
      }
      const navigated = frame => progress.log('navigated to ' + JSON.stringify(frame.url()));
      if (__testHookAfterPointerAction) this.on('framenavigated', navigated);
      try {
        const pending = dispatch(payload);
        const retry = method === 'click' ? await progress.wait(pending, true) : await pending;
        if (retry) {
          await progress.retry(retry);
          if (retryInClient && performance.now() < end)
            await pause(Math.min(15, end - performance.now()));
          continue;
        }
        if (__testHookAfterPointerAction) {
          progress.log('waiting for scheduled navigations to finish');
          await progress.wait(__testHookAfterPointerAction());
        }
        // Chromium can acknowledge mouse-up just before forwarding console
        // messages from synchronous click listeners. Drain the event pipe
        // before resolving the action when the caller observes those messages.
        if (method === 'click' && !payload.trial && this._driver.engine === 'chromium' &&
            (this.listenerCount('console') || this._context.listenerCount('console')))
          await progress.wait(this.#request('events'));
        // Binding callbacks triggered by native events run outside the driver's queue.
        await this._bindingDispatch;
        return before;
      } finally {
        if (__testHookAfterPointerAction) this.off('framenavigated', navigated);
      }
    }
  }
  async click(selector, options = {}, frame) {
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const end = timeout ? performance.now() + timeout : Infinity;
    const before = await this.#action('click', selector, options, timeout, end, frame);
    if (options.noWaitAfter) return;
    // In WebKit a process swap can delay the request event well beyond the
    // policy check. Wait for that specific navigation, including cancellation.
    const pending = this._pendingNavigation !== before.pending && this._pendingNavigation;
    const request = this._documentRequest !== before.request && this._documentRequest;
    if (!pending && !request) return;
    const remaining = timeout ? Math.max(1, end - performance.now()) : 0;
    await this.#withNavigationTimeout(this.click, {waitUntil:'commit',timeout:remaining}, wait =>
      wait(() => {
        if (pending && pending !== this._pendingNavigation) return true;
        // The first response can redirect before the policy check or
        // network failure. Only the last hop receives that terminal event.
        let doc = pending?.request || request;
        while (doc && doc.redirectedTo()) doc = doc.redirectedTo();
        return doc && (this._generation !== doc._generation || doc._download || doc.failure() ||
          [204,205].includes(doc.existingResponse()?.status()));
      }));
  }
  setDefaultTimeout(value) { this._timeout = checkedTimeout(value); }
  setDefaultNavigationTimeout(value) { this._navigationTimeout = value === undefined ? undefined : checkedTimeout(value); }
  async #control(method, selector, payload, options) {
    const timeout = checkedTimeout(options?.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const end = timeout ? performance.now() + timeout : Infinity;
    const precheck = method === 'control.drop' || method === 'fill' || method === 'control.selectOption' || method === 'control.selectText';
    const log = [];
    let result;
    const failure = (log, reason) => actionFailure(timeout, selector, log, reason, result?.slice(1));
    trackCallLog(() => '\nCall log:\n  - ' + ['waiting for ' + this.locator(selector), ...log, ...(result ? [result.slice(1)] : [])].join('\n  - '));
    for (;;) {
      if (result && performance.now() >= end) {
        if (log.length) throw failure(log);
        throw Error(method + ': Timeout ' + timeout + 'ms exceeded\nCall log:\n  - ' + result.slice(1));
      }
      const retryInClient = precheck && this._locatorHandlers?.size &&
        await runLocatorHandlers(this, end, failure, {log, signal:options?.signal});
      let command = retryInClient ? method + '.once' : method;
      if (!retryInClient && this._driver.pushEvents && Number.isFinite(end)) {
        const remaining = Math.ceil(end - performance.now());
        if (remaining > 0 && remaining < 35) command = method + '@' + remaining;
      }
      try { result = await this.#request(command, selector, payload); }
      catch (err) {
        const message = err.message.startsWith(command + ': ') ? err.message.slice(command.length + 2) : err.message;
        const detail = message.split('\n    at ')[0];
        err.message = method + ': ' + (/^\w*Error:/.test(detail) ? detail : 'Error: ' + detail) + '\nCall log:\n  - waiting for ' + this.locator(selector);
        throw err;
      }
      if (!result.startsWith('~')) return result;
      if (retryInClient && performance.now() < end)
        await pause(Math.min(15, end - performance.now()));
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
  async _drop(selector, payload, options) {
    await this.#control('control.drop', selector, await dropPayload(payload, options?.position), options);
  }
  #highlights = new Map();
  async _highlight(frame, selector, visible, style) {
    await this._driver.run(async () => {
      if (frame.isDetached()) throw Error('Frame was detached');
      const items = new Map(this.#highlights.get(frame));
      if (visible) items.set(selector, style);
      else if (selector === undefined) items.clear();
      else items.delete(selector);
      await this.#send('setHighlights', frame.parentFrame() ? frame._id : '', JSON.stringify([...items]));
      if (items.size) this.#highlights.set(frame, items);
      else this.#highlights.delete(frame);
    });
  }
  async hideHighlight() {
    await Promise.all([...this.#highlights.keys()].map(frame => this._highlight(frame, undefined, false)));
  }
  _restoreHighlights(frame) {
    if (!frame.parentFrame()) this.screencast._restore();
    if (!this.#highlights.has(frame)) return;
    this._driver.detached(async () => {
      const current = this.#highlights.get(frame);
      if (this.isClosed() || this._closing || frame.isDetached() || !current) return;
      await this.#send('setHighlights', frame.parentFrame() ? frame._id : '', JSON.stringify([...current]));
    }).catch(error => {
      if (!this.isClosed() && !frame.isDetached() && !/Execution context was destroyed/.test(error.message))
        this._eventFailure = error;
    });
  }
  async dispatchEvent(selector, type, init = {}, options) {
    if (selector.includes('internal:control=')) {
      const element = await this.waitForSelector(selector, {...options, strict:true, state:'attached'});
      try { return await this._dispatchToElement(element, type, init); }
      finally { await element.dispose(); }
    }
    const encoded = serializeArgument(init, this);
    const payload = containsHandles(encoded) ? {type,encoded} : {type,init};
    await this.#control('control.dispatchEvent', selector, JSON.stringify(payload), options);
  }
  #nextAriaFrame = 0;
  _failureAriaSnapshot(options) {
    return abortable(options.signal, () => this.#ariaSnapshot('failureAriaSnapshot', options));
  }
  ariaSnapshot(selector, options) { return abortable((typeof selector === 'string' ? options : selector)?.signal, () => this.#ariaSnapshot('ariaSnapshot', selector, options)); }
  ariaSnapshotJSON(selector, options) { return abortable((typeof selector === 'string' ? options : selector)?.signal, () => this.#ariaSnapshot('ariaSnapshotJSON', selector, options)); }
  async #ariaSnapshot(method, selector, options = {}) {
    if (typeof selector !== 'string') {
      options = selector || {};
      selector = 'body, frameset, :root:not(html) >> nth=0';
    }
    const {signal, ...settings} = options;
    const payload = JSON.stringify({...settings, nextFrame:this.#nextAriaFrame});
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
  async _resolveSelector(selector, sdkLanguage) {
    const result = JSON.parse(await this.#control('control.ariaSnapshotRef', selector, '{}'));
    let locatorCode;
    if (sdkLanguage === 'javascript') locatorCode = result.display;
    else if (sdkLanguage) {
      const {formatLocator} = await import('./recorder/locators.js');
      locatorCode = formatLocator(sdkLanguage, result.selector);
    }
    return {resolvedSelector:result.selector, locatorCode};
  }
  async _normalizeAriaSnapshotRef(ref) {
    const {resolvedSelector:selector, locatorCode:display} = await this._resolveSelector(ref, 'javascript');
    return this._query(selector, display);
  }
  _selectorVisible(handle) { return handle._visible(true); }
  waitForSelector(selector, options) { return waitForSelector(this, this, selector, options); }
  async waitForTimeout(ms) {
    return this._context.tracing._wait(this, 'waitForTimeout', String(ms), delay(ms));
  }
  async #withNavigationTimeout(api, {waitUntil = 'load', timeout = this._navigationTimeout ?? this._timeout ?? this._context._navigationTimeout ?? this._context._timeout ?? 30000} = {}, run) {
    checkedTimeout(timeout);
    if (waitUntil === 'networkidle0') waitUntil = 'networkidle';
    if (!['load','commit','domcontentloaded','networkidle'].includes(waitUntil)) {
      const field = api === this.waitForLoadState ? 'state' : 'waitUntil';
      throw Error(field + ': expected one of (load|domcontentloaded|networkidle|commit)');
    }
    const failure = new TimeoutError((api === this.goto ? 'page.goto: ' : '') + 'Timeout ' + timeout + 'ms exceeded.');
    Error.captureStackTrace(failure, api);
    let expired = false, timer;
    const check = () => {
      if (expired) throw failure;
      if (this._crashed) throw Error('Page crashed');
      if (this._closing || this.isClosed()) throw Error('Target page, context or browser has been closed');
    };
    const wait = async matches => {
      for (;;) {
        check();
        if (matches() && (waitUntil === 'commit' || this._loadStates.has(waitUntil) ||
            (waitUntil === 'networkidle' && this._networkIdle()))) return;
        if (this._driver.pushEvents) await this._driver.waitEvent(waitUntil === 'networkidle' ? 20 : 0);
        else await this.#request('events');
      }
    };
    try {
      if (!timeout) return await run(wait, check);
      return await Promise.race([run(wait, check), new Promise((_,reject) => {
        timer = setTimeout(() => { expired = true; this._driver._notifyEvent?.(); reject(failure); }, timeout);
      })]);
    } catch (error) {
      if (error !== failure && error instanceof Error)
        error.stack += '\n' + failure.stack.split('\n').slice(1).join('\n');
      throw formatErrorStack(error);
    } finally { clearTimeout(timer); }
  }
  #urlMatches(pattern) {
    return urlMatches(pattern, this.url(), this._context._baseURL);
  }
  async waitForURL(pattern, options) {
    // A single driver response may deliver several History API commits.
    // Match each URL while this wait is active, even if a router replaces
    // it before the next poll. Leave predicate errors on the caller's stack.
    const urls = [];
    const observe = frame => {
      if (frame === this.mainFrame()) urls.push(frame.url());
    };
    this.on('framenavigated', observe);
    try {
      await this.#withNavigationTimeout(this.waitForURL, options, wait => {
        let matched = this.#urlMatches(pattern);
        return wait(() => {
          if (!matched) matched = urls.some(url => urlMatches(pattern, url, this._context._baseURL));
          urls.length = 0;
          return matched;
        });
      });
    } finally { this.off('framenavigated', observe); }
  }
  async waitForLoadState(state = 'load', options) {
    return this._context.tracing._wait(this, 'waitForLoadState', state, () => this.#waitForLoadState(state, options));
  }
  async #waitForLoadState(state, options) {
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
    return this._context.tracing._wait(this, 'waitForNavigation', '', this.#waitForNavigation(options));
  }
  async #waitForNavigation(options) {
    const before = this._navigations;
    const previous = this._documentRequest;
    let aborted = this._navigationAborted, redirect = this._redirect;
    const visited = [];
    let last = before;
    try {
      await this.#withNavigationTimeout(this.waitForNavigation, options, wait => wait(() => {
        if (last !== this._navigations) {
          last = this._navigations;
          if (visited.length === 20) visited.shift();
          visited.push(this.url());
        }
        if (redirect !== this._redirect) {
          if (!this._redirect.done) return false;
          redirect = this._redirect;
          if (redirect.error) throw redirect.error;
          aborted = this._navigationAborted;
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
  textContent(selector, options) { return this._readControl(null, 'textContent', selector, options); }
  inputValue(selector, options) { return this._readControl(null, 'inputValue', selector, options); }
  async _readControlOnce(frame, method, selector, arg = '') {
    const value = frame ? await this._frameRead(frame, method, selector, arg) : await this.#request(method, selector, arg);
    return method === 'getAttribute' || method.startsWith('is') ? JSON.parse(value) : value;
  }
  async _readControl(frame, method, selector, options = {}, arg) {
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    const end = timeout ? performance.now() + timeout : Infinity;
    const target = (options.strict ?? this._context._strictSelectors) ? selector : this.locator(selector).first()._selector;
    for (;;) {
      try {
        return await this._readControlOnce(frame, method, target, arg);
      } catch (error) {
        const missing = /^(?:handle\.inFrame|textContent|inputValue|getAttribute|innerHTML|innerText|is[A-Z]\w+): (?:Error: )?waiting for /.test(error.message);
        if (this._closing || frame?.isDetached() || (!missing && !documentReplaced(error))) throw error;
        if (performance.now() >= end)
          throw new TimeoutError(method + ': Timeout ' + timeout + 'ms exceeded waiting for ' + this.locator(selector));
        await pause(Math.min(15, end - performance.now()));
      }
    }
  }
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

  // Without a signal these reads observe the page once. A cancellable read
  // waits for its element, like upstream, but keeps the strict selection.
  _cancellableRead(frame, method, selector, options) {
    return this._readControl(frame, method, selector, {strict:true, ...options});
  }
  async innerHTML(selector, options) { return options?.signal ? this._cancellableRead(null, 'innerHTML', selector, options) : await this.#request('innerHTML', selector); }
  async innerText(selector, options) { return options?.signal ? this._cancellableRead(null, 'innerText', selector, options) : await this.#request('innerText', selector); }
  async isChecked(selector, options) { return options?.signal ? this._cancellableRead(null, 'isChecked', selector, options) : JSON.parse(await this.#request('isChecked', selector)); }
  async isEnabled(selector, options) { return options?.signal ? this._cancellableRead(null, 'isEnabled', selector, options) : JSON.parse(await this.#request('isEnabled', selector)); }
  async isDisabled(selector, options) { return options?.signal ? this._cancellableRead(null, 'isDisabled', selector, options) : JSON.parse(await this.#request('isDisabled', selector)); }
  async isEditable(selector, options) { return options?.signal ? this._cancellableRead(null, 'isEditable', selector, options) : JSON.parse(await this.#request('isEditable', selector)); }
  async allTextContents(selector) { return JSON.parse(await this.#request('allTextContents', selector)); }
  async allInnerTexts(selector) { return JSON.parse(await this.#request('allInnerTexts', selector)); }
  getAttribute(selector, name, options) { return this._readControl(null, 'getAttribute', selector, options, name); }
  async boundingBox(selector) { return JSON.parse(await this.#request('boundingBox', selector)); }
  async #elementAction(method, selector, options = {}) {
    const timeout = checkedTimeout(options.timeout ?? this._timeout ?? this._context._timeout ?? 30000);
    await this.#action(method, selector, options, timeout, timeout ? performance.now() + timeout : Infinity);
  }
  // A drag endpoint which releases the driver queue while it is not ready.
  _dragPoint(selector, options, timeout, end) {
    return this.#action('hover', selector, options, timeout, end, undefined, {strict:!!options.strict, steps:options.steps});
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
      (options.url === undefined || urlMatches(options.url, frame.url(), this._context._baseURL))) || null;
  }
  _refreshDocument() { return this.#request('frameTree'); }
  _readFrameEvents() { return this.#request('events'); }
  _emitFrame(name, frame) {
    if (name === 'framedetached') {
      this.#highlights.delete(frame);
      frame._interruptReads('Frame was detached');
    }
    if (name === 'framenavigated' && !frame.parentFrame()) this.screencast._restore();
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
  _updateExecutionContexts(contexts) {
    if (!this.delegate || !contexts) return;
    const byId = this.delegate._contextIdToContext;
    byId.clear();
    for (const context of contexts) byId.set(context.id, context);
  }
  _document({url, main, groups, contexts}) {
    this._updateExecutionContexts(contexts);
    this._framesDirty = false;
    const root = this.mainFrame();
    // The address bar can retain userinfo while location.href omits it.
    // Never carry those credentials over to a different document.
    if (root.url().includes('@') && root.url() !== url && URL.canParse(root.url())) {
      const current = new URL(root.url());
      current.username = current.password = '';
      if (current.href === url) url = root.url();
    }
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
      const effectiveUrl = remote && current?._commits > 0 && current._url ? current._url : url;
      if (!current) attached.push(frame);
      if (!current || current._url !== effectiveUrl) navigated.push(frame);
      frame._id = id;
      frame._parent = parent;
      frame._name = name;
      frame._url = effectiveUrl;
      recordStorageOrigin(this._context, effectiveUrl);
      frame._remote = remote || !!parent._remote;
      frame._protocolOnly = !!parent._protocolOnly;
      frame._prefix = parent._prefix + 'iframe, frame >> nth=' + index + ' >> internal:control=enter-frame >> ';
      frame._path = [...parent._path,slot];
      all.push(frame);
      previous.delete(id);
      known.set(id,frame);
      return frame;
    };
    let skipped = false;
    for (const {main,url:own,ids,frames} of groups) {
      const local = [known.get(main)];
      // The parent cannot read the address of a frame of another origin. A
      // reported commit is at least as recent as the frame's own answer.
      const [frame] = local;
      if (own && frame !== root && frame?._remote && !frame._commits && frame._url !== own) {
        frame._url = own;
        if (!navigated.includes(frame)) navigated.push(frame);
      }
      const counts = new Map();
      for (const [i,entry] of frames.entries()) {
        const {parent,slot,name,url,opaque,initial} = entry;
        const owner = local[parent];
        if (!ids[i] || !owner) {
          skipped = true;
          local.push(undefined);
          continue;
        }
        const index = counts.get(owner) ?? 0;
        counts.set(owner, index + 1);
        // An interrupted javascript: load can leave the initial empty document
        // accessible without committing a navigation.
        const address = initial && this._driver.engine !== 'webkit' ? '' : url;
        local.push(add(ids[i],owner,index,slot,name,address,opaque));
      }
    }
    if (skipped) this._framesDirty = true;
    // Closed shadow roots are invisible to document queries. The inspector
    // still reports the child and can resolve its owner and execution world.
    for (const [id,path] of this._framePaths) {
      if (known.has(id) || id === main) continue;
      const parent = path.slice(0,-1).reduce((parent,i) => all.filter(f => f._parent === parent)[i],root);
      const current = previous.get(id);
      if (parent) add(id,parent,path.at(-1),path.at(-1),current?.name() ?? '',current?.url() || 'about:blank',true)._protocolOnly = true;
    }
    this._children = all.slice(1);
    this._networkFrames.clear();
    for (const frame of this._children) this._networkFrames.set(frame._id,frame);
    for (const frame of [...previous.values()].reverse()) this._emitFrame('framedetached',frame);
    for (const frame of attached) this._emitFrame('frameattached',frame);
    for (const frame of navigated) this._emitFrame('framenavigated',frame);
  }
  async addLocatorHandler(locator, handler, {times = Infinity, noWaitAfter = false} = {}) {
    if (locator._frame !== this.mainFrame()) throw Error('Locator must belong to the main frame of this page');
    if (typeof handler !== 'function') throw TypeError('Expected a locator handler function');
    if (times === 0) return;
    if (times !== Infinity && (!Number.isSafeInteger(times) || times < 1))
      throw TypeError('times must be a positive integer');
    await this._context.tracing._event(this, 'registerLocatorHandler', locator._selector);
    (this._locatorHandlers ??= new Set()).add({locator, handler:locator => outsideOperation(() => handler(locator)), times, noWaitAfter});
  }
  async removeLocatorHandler(locator) {
    await this._context.tracing._event(this, 'unregisterLocatorHandler');
    for (const entry of this._locatorHandlers ?? []) {
      if (entry.locator._frame === locator._frame && entry.locator._selector === locator._selector)
        this._locatorHandlers.delete(entry);
    }
  }

  async _assert(options, selector = ':root') {
    await this.#request('expect', selector, JSON.stringify({isNot: false, ...options}));
  }
  async isHidden(selector) { return !await this.isVisible(selector); }
  setChecked(selector, value, options) { return value ? this.check(selector, options) : this.uncheck(selector, options); }

  close({reason, runBeforeUnload = false} = {}) {
    if (this._context._owned && !this._popup && (this._context._stopTestCapture || this._context._captureClosing))
      return this._context.close({reason});
    if (runBeforeUnload && (!this._context._owned || this._popup)) {
      return this._driver.closePage(this, async () => {
        if (this.isClosed() || this._closing) return;
        await this.#send('runBeforeUnload');
        this._unloading = true;
        this._listen();
      });
    }
    this._closeReason ??= reason;
    if (!this._context._hars?.size || this._closing || this.isClosed()) return this.#finishVideo();
    if (!this._context._owned || this._popup) return settleHarPage(this).then(() => this.#finishVideo());
    return saveHars(this._context).then(async error => {
      await this.#finishVideo();
      if (error) throw error;
    });
  }
  #finishVideo() {
    this._beginClose();
    if (!this._video) return this.#close();
    const videos = this._driver.videos;
    const owner = this._context._owned && !this._popup;
    return (owner ? videos.finish(this._context._video) : videos.finishPage(this._id)).then(() => this.#close());
  }
  #close() {
    return this._driver.closePage(this, async () => {
      if (this.isClosed())
        return;
      if (this._context._owned && !this._popup)
        return this._context._close();
      await this.#send('closePage');
      this._driver.routes.delete(this._id);
      this._driver.pages.delete(this._id);
      this._context._pages.delete(this);
      this._closed();
    }).then(() => this._context._isolatedClosed);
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

// WebUI redirects to the original profile can terminate an isolated browser.
const restrictedWebUI = new Set(['apps', 'extensions', 'help', 'history', 'password-manager', 'settings']);
async function checkWebUI(page, url) {
  if (page._driver.engine !== 'chromium' || page._context._default) return;
  const match = /^(?:view-source:)?(?:chrome|edge):[\\/]*([^/?#]+)/i.exec(url.trim());
  if (!match) return;
  const host = URL.parse('http://' + match[1])?.hostname;
  if (!restrictedWebUI.has(host)) return;
  if (host !== 'history' && (await page._driver.userAgent()).includes('Edg/')) return;
  throw Error(`Cannot navigate to "${url}" in an isolated browser context. Use browserType.launchPersistentContext() instead.`);
}

function completeURL(url) {
  return typeof url === 'string' && /^(?:localhost|127\.0\.0\.1)(?:[/:?#]|$)/.test(url) ? 'http://' + url : url;
}

// The protocol sets the referrer on the initial document request only. A
// global extra header would also overwrite each subresource's own policy.
function navigationReferer(page, value) {
  const header = page._headers?.findLast(h => h.name.toLowerCase() === 'referer')?.value;
  if (value === undefined) return header ?? '';
  if (typeof value !== 'string') throw TypeError('referer must be a string');
  headerList({referer:value});
  if (header !== undefined && header !== value) throw Error('"referer" is already specified as extra HTTP header');
  return value;
}

// A plus sign separates keys unless it is itself the next key.
function splitKeys(combo) {
  const keys = [''];
  for (const char of combo) {
    if (char === '+' && keys.at(-1)) keys.push('');
    else keys[keys.length - 1] += char;
  }
  return keys;
}

function checkedTimeout(value) {
  if (!Number.isFinite(value) || value < 0) throw TypeError('Expected a non-negative timeout');
  return value;
}

function actionFailure(timeout, selector, log, reason, retry) {
  const callLog = log.length ? '\nCall log:\n  - ' + log.join('\n  - ') : '';
  if (reason) return Error(reason + callLog);
  return new TimeoutError('Timeout ' + timeout + 'ms exceeded waiting for ' + selector + (retry ? ': ' + retry : '') + callLog);
}

function navigationError(error, options, visited) {
  const target = options.url === undefined ? '' : ' to ' +
    (typeof options.url === 'string' ? JSON.stringify(options.url) : String(options.url));
  const log = ['waiting for navigation' + target + ' until "' + (options.waitUntil ?? 'load') + '"',
    ...visited.map(url => 'navigated to "' + url + '"')];
  error.message += '\nCall log:\n  - ' + log.join('\n  - ');
  return error;
}

// Position of the options for each selector action and read with a signal.
for (const [method, index] of Object.entries({
  blur:1, check:1, click:1, dblclick:1, dispatchEvent:3, _drop:2, fill:2, focus:1, getAttribute:2, hover:1,
  inputValue:1, press:2, _readControl:3, scrollIntoViewIfNeeded:1, selectOption:2, selectText:1, setChecked:2,
  tap:1, textContent:1, type:2, uncheck:1, waitForSelector:1,
})) {
  const run = Page.prototype[method];
  Page.prototype[method] = function(...args) {
    const signal = args[index]?.signal;
    return signal ? abortable(signal, () => run.apply(this, args), method === '_readControl' ? args[2] : args[0],
      method === '_readControl' ? 'frame.' + args[1] : 'page.' + method) : run.apply(this, args);
  };
}

class Frame extends Queries {
  _path = [];
  #url = 'about:blank';
  #generation;
  _commits = 0;
  constructor(page) {
    super();
    installEvents(this);
    this._frame = this;
    this._page = page;
    this._prefix = '';
    this._parent = null;
    this._name = '';
    this.#generation = page._generation;
    // The pinned implementation fixtures can inspect weak references in
    // either execution world. Keep this internal API off the public Frame.
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      this._channel = {resolveSelector:({selector, sdkLanguage}) =>
        page._resolveSelector(this._targetSelector(selector), sdkLanguage)};
      this.context = async world => {
        if (world !== 'main' && world !== 'utility') throw Error('Unknown execution world');
        return { evaluate: (fn, arg) => this.evaluateExpression(undefined, String(fn),
          {isFunction:typeof fn === 'function', world}, arg) };
      };
    }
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
  get webmcp() { return this._webmcp ??= new WebMCP(this); }
  page() { return this._page; }
  url() { return this._url; }
  name() { return this._name; }
  parentFrame() { return this._parent; }
  title() { return this._parent ? this.evaluate(() => document.title) : this._page.title(); }
  content(options) {
    return this._parent ? this._page._frameContent(this, options?.includeShadow) : this._page.content(options);
  }
  waitForTimeout(ms) { return this._page.waitForTimeout(ms); }
  // Server-side frame hook used by the inspector and test fixtures. Keep
  // utility-world instrumentation out of the web page's own global object.
  async evaluateExpression(progress, expression, {isFunction, world = 'main'} = {}, arg) {
    if (this.isDetached()) throw Error('Frame was detached');
    if (typeof expression !== 'string') throw TypeError('Expected script source');
    const source = isFunction ? '(' + expression + ')(' + (JSON.stringify(arg) ?? '') + ')' : expression;
    const evaluation = world === 'utility' ? this._page._utilityEvaluate(this, source) : this.evaluate(source);
    return progress?.race ? progress.race(evaluation) : evaluation;
  }
  // Internal inspector read. Unlike evaluate(), this must not wait for a
  // paused navigation, a dialog or a replacement execution context.
  async nonStallingRawEvaluateInExistingMainContext(expression) {
    const page = this._page;
    if (this._parent && this.isDetached()) throw Error('Frame was detached');
    if (this._pendingDocument || (!this._parent && page._pendingNavigation))
      throw Error('Frame is currently attempting a navigation');
    if (page._dialog) throw Error('Open JavaScript dialog prevents evaluation');
    if (this._parent && !this.url()) throw Error('Frame does not yet have a main execution context');
    const interrupted = Promise.withResolvers();
    const check = () => { if (interrupted.error) throw interrupted.error; };
    (this._reads ??= new Set()).add(interrupted);
    try {
      return await Promise.race([page._rawEvaluate(this, expression, check), interrupted.promise]);
    } finally {
      this._reads.delete(interrupted);
    }
  }
  _interruptReads(message = 'Navigation interrupted the evaluation') {
    if (!this._reads?.size) return;
    for (const read of this._reads) {
      read.error = Error(message);
      read.reject(read.error);
    }
  }
  async goto(url, options = {}) {
    if (!this._parent) return this._page.goto(url, options);
    try { return await this.#gotoChild(url, options); }
    finally { await this._page._driver._doSlowMo(this); }
  }
  async #gotoChild(url, options) {
    if (this.isDetached()) throw Error('Frame was detached');
    const before = this._documentRequest;
    const commit = this._commits;
    const base = this._page._context._baseURL;
    const target = new URL(base ? url : completeURL(url), base).href;
    await checkWebUI(this._page, target);
    await this._page._navigateChild(this._id, target, options.referer);
    await this.#waitForDocument(options, () => {
      const request = this._documentRequest;
      if (request && request !== before && !request._redirect && request.failure()) throw Error(request.failure().errorText);
      return this._commits !== commit;
    });
    return before === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
  }
  async waitForNavigation(options = {}) {
    if (!this._parent) return this._page.waitForNavigation(options);
    const before = this._documentRequest;
    const commit = this._commits;
    const pattern = options.url;
    try {
      await this.#waitForDocument(options, url => {
        const request = this._documentRequest;
        if (request && request !== before && !request._redirect && request.failure()) throw Error(request.failure().errorText);
        return this._commits !== commit && (pattern === undefined || urlMatches(pattern, url, this._page._context._baseURL));
      });
    } catch (error) {
      if (this.isDetached() || !this._page._networkFrames.has(this._id)) error.message = 'Navigating frame was detached';
      throw navigationError(error, options, commit === this._commits ? [] : [this.url()]);
    }
    return before === this._documentRequest ? null : this._documentRequest?.existingResponse() ?? null;
  }
  async waitForURL(pattern, options = {}) {
    if (!this._parent) return this._page.waitForURL(pattern, options);
    return this.#waitForDocument(options, url => urlMatches(pattern, url, this._page._context._baseURL));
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
      // A local lookup can fail between execution contexts without reading
      // the browser pipe. Let the next commit, context or detach arrive.
      if (!state) {
        await page._readFrameEvents();
        continue;
      }
      if (matches(state[0]) && (waitUntil === 'commit' || (waitUntil === 'load' && state[1] === 'complete') ||
          (waitUntil === 'domcontentloaded' && state[1] !== 'loading') ||
          (waitUntil === 'networkidle' && page._networkIdle()))) {
        this._url = state[0];
        return;
      }
      await delay(15);
    }
  }
  click(selector, options) {
    if (!this._parent) return this._page.click(selector, options);
    if (this.isDetached()) return Promise.reject(Error('Frame was detached'));
    return this._page.click(selector, options, this);
  }
  // A Frame already has an identity. Its index can change when a sibling
  // is inserted, and a closed shadow root may hide the owner from selectors.
  _targetSelector(selector) {
    if (this.isDetached()) throw Error('Frame was detached');
    if (typeof selector !== 'string') throw TypeError('Expected string selector');
    return this._parent ? 'internal:frames=' + JSON.stringify({chain:frameChain(this), selector}) : selector;
  }
  async #act(method, selector, ...args) {
    return this._page[method](this._targetSelector(selector), ...args);
  }
  press(selector, key, options) { return this.#act('press', selector, key, options); }
  focus(selector, options) { return this.#act('focus', selector, options); }
  blur(selector, options) { return this.#act('blur', selector, options); }
  check(selector, options) { return this.#act('check', selector, options); }
  uncheck(selector, options) { return this.#act('uncheck', selector, options); }
  setChecked(selector, checked, options) { return this.#act('setChecked', selector, checked, options); }
  dblclick(selector, options) { return this.#act('dblclick', selector, options); }
  type(selector, text, options) { return this.#act('type', selector, text, options); }
  selectOption(selector, values, options) { return this.#act('selectOption', selector, values, options); }
  dispatchEvent(selector, type, init, options) { return this.#act('dispatchEvent', selector, type, init, options); }
  hover(selector, options) { return this.#act('hover', selector, options); }
  fill(selector, value, options) { return this.#act('fill', selector, value, options); }
  tap(selector, options) { return this.#act('tap', selector, options); }
  setInputFiles(selector, files, options) { return this.#act('setInputFiles', selector, files, options); }
  async dragAndDrop(source, target, options) {
    return this._page.dragAndDrop(this._targetSelector(source), this._targetSelector(target), options);
  }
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
  async waitForFunction(fn,arg,options) {
    if (this._page._framesDirty) await this._page._refreshDocument();
    if (this._parent && this.isDetached()) throw Error('Frame was detached');
    return this._page._waitForFunction('',fn,arg,options,this._path);
  }
  waitForSelector(selector, options) {
    return abortable(options?.signal, () =>
      waitForSelector(this._parent ? this : this._page, this._page, selector, options, undefined, 'frame.waitForSelector'),
      selector, 'frame.waitForSelector');
  }
  async setContent(html, options) {
    if (!this._parent) return this._page.setContent(html, options);
    if (this.isDetached()) throw Error('Frame was detached');
    return this._page._evaluateInFrame(this, html => {
      const doc = document;
      return new Promise(resolve => {
        doc.open(); window.addEventListener('load', () => resolve(), {once:true});
        doc.write(html); doc.close();
      });
    }, html, false, undefined, 'setContent');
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
  Frame.prototype[method] = async function(selector, arg, options) {
    if (!this._parent) return this._page[method](selector, arg, options);
    if (method === 'getAttribute') return this._page._readControl(this, method, selector, options, arg);
    if (method === 'inputValue' || method === 'textContent')
      return this._page._readControl(this, method, selector, arg);
    if (arg?.signal && method !== 'isVisible') return this._page._cancellableRead(this, method, selector, arg);
    const value = await this._page._frameRead(this, method, selector);
    return method.startsWith('is') ? JSON.parse(value) : value;
  };
}

// Constructor identities for the reference heap inspector.
export const _scopeClasses = fixtureBrowsers && {Browser, BrowserContext, Page:PageChannel};
