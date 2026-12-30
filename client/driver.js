import { traceLocations } from './tracing.js';
import { resolveRoute } from './routes.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { browserExecutablePath, findExecutable, fixtureBrowsers } from './browser-types.js';

export { browserExecutablePath, fixtureBrowsers };
import { hooks } from './instrumentation.js';

// Chromium may exit before its ProcessSingleton diagnostic reaches stderr.
// Own each explicit temporary profile until the corresponding process closes.
const persistentProfiles = new Set();
const profileError = 'Chromium failed to create a ProcessSingleton. This usually means that the profile is already in use by another instance of Chromium.';

function routedUserAgent(event) {
  const headers = event.request?.headers ?? event.headers ?? {};
  const fields = Array.isArray(headers) ? headers.map(h => [h.name, h.value]) : Object.entries(headers);
  return fields.find(([name]) => name.toLowerCase() === 'user-agent')?.[1];
}

// Inspecting the page never waits for the network. If a request pauses during
// one of these commands, its handler can finish after the command returns. A
// navigation, in contrast, cannot complete without the handler's decision.
const inspections = new Set(['events','frameTree','expect','count','url','title','content','snapshot',
  'textContent','inputValue','innerHTML','innerText','getAttribute','boundingBox','allInnerTexts','allTextContents',
  'isVisible','isChecked','isEnabled','isDisabled','isEditable']);
const yieldsToRoutes = method => inspections.has(method) || method.startsWith('handle.');

// Unlike readline, split only on LF. U+2028 and U+2029 are valid inside a JSON
// string. A partial line stays in chunks, so large replies are joined once.
function readLines(stream, receive) {
  let partial = [];
  stream.on('data', chunk => {
    let start = 0;
    for (let end; (end = chunk.indexOf(10, start)) !== -1; start = end + 1) {
      if (!partial.length) {
        receive(chunk.toString('utf8', start, end));
        continue;
      }
      partial.push(chunk.subarray(start, end));
      const line = Buffer.concat(partial).toString('utf8');
      partial = [];
      receive(line);
    }
    if (start < chunk.length) partial.push(chunk.subarray(start));
  });
  stream.on('end', () => {
    if (partial.length) receive(Buffer.concat(partial).toString('utf8'));
  });
}

const FIREFOX_PREF_NAME = /^[A-Za-z0-9_.-]{1,256}$/;

function encodeFirefoxUserPrefs(prefs) {
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs))
    throw new TypeError('firefoxUserPrefs must be a plain object');
  const validated = {};
  for (const [name, value] of Object.entries(prefs)) {
    if (!FIREFOX_PREF_NAME.test(name))
      throw new Error(`Invalid Firefox user preference name: ${name}`);
    if (typeof value === 'boolean') {
      validated[name] = value;
    } else if (typeof value === 'string') {
      if (/[\0\u2028\u2029]/.test(value))
        throw new Error(`Invalid character in Firefox user preference value for ${name}`);
      validated[name] = value;
    } else if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < -2147483648 || value > 2147483647)
        throw new RangeError(`Firefox user preference ${name} must be a 32-bit signed integer`);
      validated[name] = value;
    } else {
      throw new TypeError(`Firefox user preference ${name} must be a string, boolean, or integer`);
    }
  }
  return Object.keys(validated).length ? JSON.stringify(validated) : '';
}

export class Driver {
  routes = new Map();
  pages = new Map();
  contexts = new Map();
  sessions = new Map();
  // Raw Chromium targets also include auto-attached pages, frames and workers.
  _sessions = new Map();

  #detachTarget(id) {
    if (!this._sessions.delete(id)) return;
    for (const [child, target] of this._sessions)
      if (target.parent === id) this.#detachTarget(child);
  }
  // Set by the first context with recordVideo.
  videos;
  #userAgent;
  #inRoute = new AsyncLocalStorage();
  #routeStorage = new Map();
  version = '';
  pushEvents = false;
  #eventWaiters = new Set();
  #blockingRoutes = 0;
  #child;
  #browserPid;
  #hasTransport = false;
  #probeVersion;
  #profileConflict = false;
  #exited;
  #onClose;
  #exitHook;
  #shutdownAcknowledged = false;
  #failure;
  #shutdownRequested = false;
  #pending;
  #nextId = 1;
  #contentPrefix = '__blood_content_' + randomUUID() + '_';
  #contentSequence = 0;
  #tail = Promise.resolve();
  #traceLocation = new AsyncLocalStorage();
  #eventReads = new WeakMap();
  #backgroundRead;

  // Delay once at the action boundary, outside the serialized transport.
  // Retried probes, event reads and route callbacks must keep making progress.
  async _doSlowMo() {
    if (this.slowMo) await new Promise(resolve => setTimeout(resolve, this.slowMo));
  }

  constructor({ driverPath, executablePath, channel, engine, _referenceProxyPort, setup, slowMo = 0, firefoxUserPrefs, env: launchEnv }, onClose) {
    if (!Number.isFinite(slowMo) || slowMo < 0 || slowMo > 2147483647)
      throw new TypeError('slowMo must be a non-negative number of milliseconds up to 2147483647');
    this.slowMo = slowMo;
    // Route protocol operations through CDP while retaining the launch backend.
    this.engine = engine === 'blood' ? 'chromium' : engine;
    this.#onClose = onClose;
    const env = { ...process.env, BLOOD_DRIVER_MODE: '1', BLOOD_ENGINE: engine };
    delete env.BLOOD_CLICK_BINDING;
    if (engine === 'chromium' && env.BLOOD_CLICK_ACK === '1')
      env.BLOOD_CLICK_BINDING = '__bwClick_' + randomUUID().replaceAll('-', '');
    delete env.BLOOD_REFERENCE_PROXY_PORT;
    delete env.BLOOD_FIREFOX_PREFS;
    if (env.BLOOD_UPSTREAM_REFERENCE === '1' && _referenceProxyPort !== undefined)
      env.BLOOD_REFERENCE_PROXY_PORT = String(_referenceProxyPort);
    // Never inherit a profile, port or endpoint from the surrounding process.
    if (setup) env.BLOOD_BROWSER_SETUP = JSON.stringify(setup.transport ? {...setup, world:randomUUID()} : setup);
    else delete env.BLOOD_BROWSER_SETUP;
    if (engine === 'firefox') {
      if (firefoxUserPrefs !== undefined) {
        const encoded = encodeFirefoxUserPrefs(firefoxUserPrefs);
        if (encoded) env.BLOOD_FIREFOX_PREFS = encoded;
      }
      if (launchEnv && typeof launchEnv === 'object' && Object.hasOwn(launchEnv, 'PLAYWRIGHT_FIREFOX_POLICIES_JSON')) {
        const policies = launchEnv.PLAYWRIGHT_FIREFOX_POLICIES_JSON;
        if (policies === undefined) delete env.PLAYWRIGHT_FIREFOX_POLICIES_JSON;
        else if (typeof policies !== 'string') throw new TypeError('PLAYWRIGHT_FIREFOX_POLICIES_JSON must be a string');
        else env.PLAYWRIGHT_FIREFOX_POLICIES_JSON = policies;
      }
    } else if (firefoxUserPrefs !== undefined) {
      throw new Error('firefoxUserPrefs is only supported in Firefox');
    }
    const key = engine === 'blood' ? 'BLOOD_BROWSER' : engine.toUpperCase();
    const executable = executablePath ?? browserExecutablePath(engine, setup?.headed || channel === 'chromium');
    if (engine === 'blood' && !findExecutable(executable))
      throw Error('Cannot launch Blood Browser at ' + executable + '. Run bloodwright install blood, or set BLOOD_BROWSER or executablePath.');
    if (executable || executablePath !== undefined) {
      env[key] = executable;
    } else if (engine !== 'chromium') {
      if (!driverPath && !env.BLOOD_DRIVER)
        throw new Error('Missing ' + engine + ' executable. Set ' + key + ' or executablePath.');
      env[key] = engine;
    }
    // Alternative drivers can be used without installing a browser.
    this.#hasTransport = Boolean(setup?.transport);
    this.#probeVersion = !setup?.transport && Boolean(executable && findExecutable(executable));
    const driver = driverPath || env.BLOOD_DRIVER || './form-test';
    // Windows CreateProcess does not recognize Node shebangs.
    const script = process.platform === 'win32' && /\.[cm]?js$/i.test(driver);
    const profile = engine === 'chromium' && setup?.persistent && setup.profile;
    if (profile && persistentProfiles.has(profile)) throw Error(profileError);
    const child = this.#child = spawn(script ? process.execPath : driver, script ? ['--', driver] : [], {
      env,
      stdio: ['pipe', 'pipe', this.engine === 'chromium' ? 'pipe' : 'inherit'],
      keepStdio: true,
    });
    if (process.platform !== 'win32') {
      const onExit = () => this.#killTree();
      this.#exitHook = onExit;
      process.once('exit', onExit);
      child.once('close', () => {
        this.#browserPid = undefined;
        if (this.#exitHook) {
          process.off('exit', this.#exitHook);
          this.#exitHook = undefined;
        }
      });
    }
    if (profile) {
      persistentProfiles.add(profile);
      child.once('close', () => persistentProfiles.delete(profile));
    }
    // Chromium Headless Shell mirrors console.debug to stderr as well as
    // CDP. Keep genuine site logs and browser diagnostics visible.
    if (child.stderr) {
      // A fixed port does not always produce a DevToolsActivePort file.
      // Accept only this child's exact loopback startup line, before the
      // caller has been given a page. Discovery still checks the browser ID.
      const fixed = setup?.args?.find(arg => /^--remote-debugging-port=[1-9]\d*$/.test(arg));
      const endpoint = fixed && Promise.withResolvers();
      if (endpoint) {
        this.debuggingEndpoint = endpoint.promise;
        child.once('close', () => endpoint.resolve(undefined));
      }
      readLines(child.stderr, line => {
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (endpoint && line.startsWith('DevTools listening on ')) {
          const match = /^DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)(\/devtools\/browser\/[a-f0-9-]+)$/.exec(line);
          if (match && fixed === '--remote-debugging-port=' + match[1]) endpoint.resolve([match[1], match[2]]);
        }
        if (setup?.persistent && !line.includes(':INFO:CONSOLE:') && line.includes('Failed to create a ProcessSingleton'))
          this.#profileConflict = true;
        if (line.includes('Browser error: ')) {
          const sig = line.match(/Browser error: \w+ ended by signal (\d+)/);
          if (sig) this._browserSignal = Number(sig[1]);
          const code = line.match(/Browser error: \w+ exit code (\d+)/);
          if (code) this._browserExitCode = Number(code[1]);
        }
        if (!line.includes(':INFO:CONSOLE:') || !line.includes(this.#contentPrefix))
          process.stderr.write(line + '\n');
      });
      child.stderr.on('error', error => this.#fail(error));
    }
    this.#exited = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(this.#shutdownRequested && code === 0
          ? 'Target page, context or browser has been closed'
          : `Blood driver exited (${signal || code})`));
        resolve(code);
      });
    });
    for (const stream of [child, child.stdout])
      stream.on('error', error => this.#fail(error));
    child.stdin.on('error', error => {
      // On EPIPE the driver may have already written a final browserClosed
      // diagnostic on stdout before exiting; let stdout drain before failing.
      if (error?.code !== 'EPIPE' && error?.code !== 'ERR_STREAM_DESTROYED')
        return this.#fail(error);
      // A driver can also close stdin and stay alive without a diagnostic.
      setTimeout(() => { if (!this.#failure) this.#fail(error); }, 1000).unref();
    });
    readLines(child.stdout, line => this.#receive(line));
    child.stdout.on('end', () => {
      if (!this.#shutdownAcknowledged)
        this.#fail(new Error('Blood driver closed stdout unexpectedly'));
    });
  }

  nextContentMarker() { return this.#contentPrefix + ++this.#contentSequence; }
  isContentMarker(value) { return typeof value === 'string' && value.startsWith(this.#contentPrefix); }

  async ready() {
    await once(this.#child, 'spawn');
    if (!this.#probeVersion) return;
    try {
      this.version = await this.send('browser.version');
    } catch (error) {
      await this.close().catch(() => {});
      if (this.#profileConflict)
        throw Error(profileError, {cause:error});
      throw error;
    }
  }

  _notifyEvent() {
    if (!this.#eventWaiters.size) return;
    for (const wake of [...this.#eventWaiters]) wake();
  }

  waitEvent(maxMs = 0) {
    if (this.#failure) return Promise.reject(this.#failure);
    return new Promise((resolve, reject) => {
      let timer;
      const done = error => {
        if (!this.#eventWaiters.delete(wake)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const wake = error => done(error);
      this.#eventWaiters.add(wake);
      if (maxMs > 0) timer = setTimeout(() => done(), maxMs);
    });
  }

  // Queue whole operations, including creation of an owned context and file reads.
  run(operation) {
    const route = this.#inRoute.getStore();
    // A deferred route no longer owns the pipe. Queue the operation behind
    // the current command without propagating the callback into its events.
    if (route?.pollable || route?.done) return this.detached(operation);
    if (route) return Promise.reject(new Error('Nested driver operations inside a synchronous route are unsupported'));
    // Capture the caller before queueing loses the synchronous user stack.
    let frame;
    for (const ctx of this.contexts.values()) {
      if (!ctx.tracing?._recording) continue;
      const frames = traceLocations();
      if (frames.length) frame = frames;
      break;
    }
    const result = this.#tail.then(frame ? () => this.#traceLocation.run(frame, operation) : operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  // All waiters for this page observe the same ordered event stream. A
  // second empty poll would delay the very navigation they are waiting for.
  readEvents(page, operation) {
    if (this.#inRoute.getStore()) return this.run(operation);
    let read = this.#eventReads.get(page);
    if (!read) {
      // A caller commonly registers a wait immediately before its action.
      // Let that action enter the queue before we block on an empty pipe.
      read = Promise.resolve().then(() => this.run(operation)).finally(() => this.#eventReads.delete(page));
      this.#eventReads.set(page, read);
    }
    return read;
  }

  // One driver has a single browser pipe. A passive poll delivers signals
  // to every tab, so idle listeners can share it across contexts. Only the
  // initiating page should observe an error from its own validation.
  backgroundEvents(operation) {
    if (this.#backgroundRead) return this.#backgroundRead;
    const read = this.#inRoute.exit(operation).finally(() => { this.#backgroundRead = undefined; });
    this.#backgroundRead = read.catch(() => '');
    return read;
  }

  // A route callback may itself await page.close(). Release the paused
  // request before queuing the close behind the current driver command.
  closePage(page, operation) {
    const route = this.#inRoute.getStore();
    if (route?.page !== page) return this.run(operation);
    route.cancel(route.result ?? {action:'abort'});
    return this.#inRoute.exit(() => this.run(operation));
  }


  // Background work belongs to no route, even when a route handler starts it.
  detached(operation) { return this.#inRoute.exit(() => this.run(operation)); }

  outsideRoute(operation) { return this.#inRoute.exit(operation); }

  // Rule lists change immediately, including inside another handler. Queue
  // native enable/disable after the current command releases the pipe.
  updateRoutes(pages) {
    const sync = this.#inRoute.exit(() => this.run(async () => {
      for (const page of pages) await page._syncRoutes();
    }));
    // A caller outside the callback can also be the one releasing it
    // after unroute(). A synchronous navigation owns the pipe until then.
    if (!this.#inRoute.getStore() && !this.#blockingRoutes) return sync;
    sync.catch(error => { for (const page of pages) page._eventFailure = error; });
    return Promise.resolve();
  }

  contextCommand(context, method, value, operation) {
    const route = this.#inRoute.getStore();
    if (!route || route.page?._context !== context ||
        !['storage.cookies','storage.addCookies','storage.clearCookies'].includes(method))
      return this.run(operation);
    if (route.pollable || route.done) return this.#inRoute.exit(() => this.run(operation));
    const result = route.tail.then(async () => {
      if (route.done) throw Error('Route is already handled!');
      const reply = Promise.withResolvers();
      this.#routeStorage.set(route.key, reply);
      route.write({action:method, value});
      return reply.promise;
    });
    route.tail = result.catch(() => {});
    return result;
  }

  // The browser's own navigator.userAgent. The driver accepts no new commands
  // while a route is undecided, so use the header of the routed request then.
  async userAgent() {
    if (this.#userAgent) return this.#userAgent;
    const route = this.#inRoute.getStore();
    if (route && !route.done && !route.pollable) return route.userAgent();
    return this.#userAgent = await this.#inRoute.exit(() => this.run(() => this.send('userAgent')));
  }

  async send(method, { context = '', page = '', selector = '', value = '' } = {}) {
    if (this.#failure)
      throw this.#failure;
    const id = String(this.#nextId);
    const request = { id, method, context, page, selector, value };
    let call = hooks.currentCall?.();
    if (method === 'expect' && !call?.id && this.contexts.get(context)?.tracing?._recording) {
      const {traceAssertion, matcher} = JSON.parse(value);
      if (Number.isSafeInteger(traceAssertion))
        call = {...call, id:'assert@' + traceAssertion, title:'Expect ' + JSON.stringify(matcher)};
    }
    if (call) request.call = JSON.stringify(call);

    const location = this.#traceLocation.getStore();
    if (location && this.contexts.get(context)?.tracing?._recording)
      request.location = JSON.stringify(location);
    if (typeof method !== 'string' || typeof context !== 'string' || typeof page !== 'string' ||
        typeof selector !== 'string' || typeof value !== 'string')
      throw new TypeError(`${method} requires string arguments`);
    this.#nextId++;
    const reply = { id, method, page, ...Promise.withResolvers() };
    this.#pending = reply;
    // A lost pipe may still deliver a final diagnostic. The stdin error
    // handler gives it time. Any other write failure ends this command.
    this.#child.stdin.write(JSON.stringify(request) + '\n', error => {
      if (error && error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') reply.reject(error);
    });
    const result = await reply.promise;
    // Deliver the notification in the caller's async context. The pipe
    // reader belongs to the first attempt that opened this browser.
    if (reply.artifact) {
      if (process.env.DEBUG?.split(',').includes('pw:channel')) console.error('pw:channel', JSON.stringify(reply.artifact));
      this.contexts.get(context)?.tracing._artifactReady(reply.artifact.params);
    }
    return result;
  }

  #receive(line) {
    const pending = this.#pending;
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      return this.#fail(new Error('Invalid JSON from Blood driver'));
    }
    if (response?.event === 'capabilities') {
      this.pushEvents = Boolean(response.pushEvents);
      return;
    }
    if (response?.event === 'browserPid') {
      if (Number.isInteger(response.pid) && response.pid > 0) this.#browserPid = response.pid;
      return;
    }
    if (response?.event === 'browserClosed') {
      // Browser has already exited; clear its PID before reporting closure so
      // #killTree() never signals a reused process group while letting the
      // driver unwind and clean up its temporary profile.
      this.#browserPid = undefined;
      const message = typeof response.message === 'string' && response.message
        ? response.message
        : 'Browser closed the debugging pipe';
      this.#fail(new Error(message), { preserveChild: true });
      return;
    }
    const allowEvent = Boolean(pending || this.pushEvents);
    if (allowEvent && ['signal','dialog','filechooser'].includes(response?.event)) {
      if (response.serviceWorker && response.event === 'signal') {
        try { this.contexts.get(response.context)?._serviceWorkers?.signal(response); }
        catch (err) { if (pending) pending.routeError = err; }
        this._notifyEvent();
        return;
      }
      const page = this.pages.get(response.page);
      const reply = result => this.#writeLine(result);
      try {
        if (response.event === 'dialog' && (!page || pending?.method === 'closeBrowser')) reply({id:response.id,accept:false});
        else page?._signal(response,reply);
        if (response.name === 'crash' && pending && pending.page === response.page && pending.method !== 'closePage')
          pending.routeError = Error('Page crashed');
      } catch (err) {
        if (pending) pending.routeError = err;
        else if (page && !page.isClosed() && !page._closing) page._eventFailure = err;
      }
      this._notifyEvent();
      return;
    }
    if (allowEvent && (response?.event === 'video' || response?.event === 'frame')) {
      try { this.videos?.receive(response); } catch (err) { if (pending) pending.routeError = err; }
      return;
    }
    if (response?.event === 'cdpTarget') {
      const {session, parent, kind} = response;
      if (kind === null) this.#detachTarget(session);
      else this._sessions.set(session, {parent, kind});
      return;
    }
    if (pending && response?.event === 'artifact') {
      pending.artifact = response;
      return;
    }
    if (pending && response?.event === 'traceSnapshot') {
      try { this.contexts.get(response.context)?._liveSnapshot?.(response); }
      catch (error) { pending.routeError = error; }
      return;
    }
    if (allowEvent && response?.event === 'cdp') {
      // A throwing listener must not fail an unrelated command.
      try { this.sessions.get(response.session)?._message(response); }
      catch (error) { queueMicrotask(() => { throw error; }); }
      return;
    }
    if (allowEvent && response?.event === 'popup') {
      const opener = this.pages.get(response.opener);
      try {
        // Register immediately for interception and downloads. Publication
        // waits for the first main document, including a real about:blank.
        const context = this.pages.get(response.sibling)?._context;
        context?._addPage(response.page, opener ?? null, true, response.viewport);
      } catch (err) { if (pending) pending.routeError = err; }
      this._notifyEvent();
      return;
    }
    if (allowEvent && response?.event === 'page') {
      // The default context may still be under construction.
      if (!this.adoptPage) (this.earlyPages ??= []).push(response);
      else try { this.adoptPage(response); } catch (err) { if (pending) pending.routeError = err; }
      this._notifyEvent();
      return;
    }
    if (allowEvent && response?.event === 'document') {
      try { this.pages.get(response.page)?._document(JSON.parse(response.data)); }
      catch (err) { this.#fail(err); }
      this._notifyEvent();
      return;
    }
    if (allowEvent && response?.event === 'routeStorage') {
      const key = JSON.stringify([response.page, response.id]);
      const reply = this.#routeStorage.get(key);
      this.#routeStorage.delete(key);
      if (!reply) return this.#fail(Error('Unexpected route storage reply'));
      if (response.error) reply.reject(Error(response.error));
      else reply.resolve(response.value);
      return;
    }
    if (allowEvent && response?.event === 'route') {
      if (pending?.method === 'closeBrowser') {
        this.#writeLine({id:response.id, action:'abort'});
        return;
      }
      const handler = response.serviceWorker ? this.#handleSwRoute(response) : this.#handleRoute(response, pending);
      handler.catch(error => this.#fail(error));
      return;
    }
    if (!pending || response?.id !== pending.id || typeof response.ok !== 'boolean' ||
        typeof (response.ok ? response.value : response.error) !== 'string')
      return this.#fail(new Error('Invalid or out-of-order response from Blood driver'));
    this.#pending = undefined;
    if (pending.routeError) pending.reject(pending.routeError);
    else if (response.ok) {
      this.#shutdownAcknowledged = pending.method === 'closeBrowser';
      pending.resolve(response.value);
    } else {
      // Firefox may reject the next poll before reporting the replacement document.
      const lostContext = /Inspected target navigated or closed|Execution context was destroyed|Cannot find context with specified id/.test(response.error)
        || (this.engine === 'firefox' && /Failed to find execution context with id = /.test(response.error));
      const message = lostContext
        ? 'Execution context was destroyed, most likely because of a navigation. ' + response.error : response.error;
      pending.reject(new Error(pending.method + ': ' + message));
    }
  }

  async #handleRoute(event, pending) {
    const page = this.pages.get(event.page);
    const write = result => this.#writeLine({id:event.id, ...result});
    // A stalled request stays paused in the browser without a decision.
    const decide = result => write(result.action === 'stall' ? {action:'defer'} : result);
    // A click can deliver a navigation request before mouse-up returns.
    // The caller may intentionally hold that route until the click resolves.
    // Chromium navigation is itself a pending task. Other requests can
    // arrive during any command (for example fill or a trace capture), so
    // their asynchronous decisions must also yield the pipe.
    const pollable = page && (!pending || this.engine === 'chromium' || pending.method === 'events' || pending.method === 'page.poll' ||
      pending.method === 'click' || yieldsToRoutes(pending.method) ||
      (page._opener && pending.page === page._opener._id));
    const resumed = Promise.withResolvers();
    // A popup can be published before its first navigation is resumed.
    // Let the opener complete, but hold operations targeting that document.
    if (page?._opener && !page._generation && event.resource === 'document')
      page._initialRoute = resumed.promise;
    const state = {page, write, pollable, userAgent:() => routedUserAgent(event), cancel: result => closed.resolve(result), key:JSON.stringify([event.page,event.id]), tail:Promise.resolve()};
    const closed = Promise.withResolvers();
    const cancel = () => closed.resolve({action:'abort'});
    if (page) {
      page._routeCancellations.add(cancel);
      if (page._closing) cancel();
    }
    if (!pollable) ++this.#blockingRoutes;
    const decision = this.#inRoute.run(state, () => resolveRoute(this.routes.get(event.page) || [], event, page, resumed.promise, state));
    let timer, deferred = false;
    try {
      // Pollable commands can return to the queue while the browser keeps a
      // request paused. A synchronous navigation still needs a direct reply.
      if (pollable) {
        const ready = await Promise.race([decision, new Promise(resolve => setImmediate(resolve))]);
        if (ready) return decide(ready);
        deferred = true;
        write({action:'defer'});
      }
      // A test may intentionally leave a stream unanswered until page
      // teardown. Only a route still blocking the pipe needs a watchdog.
      const outcomes = [decision, closed.promise];
      if (!deferred) outcomes.push(new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Route callback timed out')), 5000);
        timer.unref();
      }));
      const result = await Promise.race(outcomes);
      await state.tail;
      if (!deferred) return decide(result);
      if (result.action !== 'stall' && !page._closing && !page.isClosed()) await this.#resumeRoute(page, event.id, result);
    } catch (error) {
      if (!deferred) {
        if (pending) pending.routeError = error;
        else if (page && !page.isClosed() && !page._closing) page._eventFailure = error;
        return write({action:'abort'});
      }
      if (!page.isClosed() && !page._closing) {
        page._eventFailure = error;
        await this.#resumeRoute(page, event.id, {action:'abort'}).catch(() => {});
      }
    } finally {
      if (!pollable) --this.#blockingRoutes;
      page?._routeCancellations.delete(cancel);
      state.done = true;
      resumed.resolve();
      clearTimeout(timer);
    }
  }

  #resumeRoute(page, id, result) {
    return this.run(() => {
      if (page._closing || page.isClosed()) return;
      return this.send('network.resume', {context:page._context._id, page:page._id, value:JSON.stringify({id, ...result})});
    });
  }

  async #handleSwRoute(event) {
    const context = this.contexts.get(event.context);
    const write = result => this.#writeLine({id:event.id, ...result});
    if (!context || !context._routes?.length) return write({action:'continue'});
    const request = context._serviceWorkers.routeRequest(event.serviceWorker, event);
    if (!request) return write({action:'continue'});
    const pageAdapter = {
      _driver: this,
      _context: context,
      _closing: context.isClosed(),
      _routeRequest: () => request,
      _routeCancellations: new Set(),
      request: context.request,
      _eventFailure: undefined,
    };
    const state = {page:pageAdapter, write, pollable:true, userAgent:() => routedUserAgent(event), cancel:result => closed.resolve(result), key:JSON.stringify([event.serviceWorker,event.id]), tail:Promise.resolve()};
    const closed = Promise.withResolvers();
    const resumed = Promise.withResolvers();
    const decision = this.#inRoute.run(state, () => resolveRoute(context._routes, event, pageAdapter, resumed.promise, state));
    let deferred = false;
    try {
      const ready = await Promise.race([decision, new Promise(resolve => setImmediate(resolve))]);
      if (ready) return write(ready.action === 'stall' ? {action:'defer'} : ready);
      deferred = true;
      write({action:'defer'});
      const result = await Promise.race([decision, closed.promise]);
      await state.tail;
      if (result.action !== 'stall' && !context.isClosed()) {
        await this.run(() => context.isClosed() ? undefined : this.send('sw.resume', {context:context._id, selector:event.serviceWorker, value:JSON.stringify({id:event.id, ...result})}));
      }
    } catch {
      if (!deferred) return write({action:'abort'});
      if (!context.isClosed()) {
        await this.run(() => context.isClosed() ? undefined : this.send('sw.resume', {context:context._id, selector:event.serviceWorker, value:JSON.stringify({id:event.id, action:'abort'})})).catch(() => {});
      }
    } finally {
      state.done = true;
      resumed.resolve();
    }
  }

  #writeLine(payload) {
    if (this.#failure || !this.#child.stdin || this.#child.stdin.destroyed || this.#child.stdin.writableEnded)
      return;
    this.#child.stdin.write(JSON.stringify(payload) + '\n', error => {
      if (error && !this.#shutdownRequested) this.#fail(error);
    });
  }

  #killTree() {
    if (this.#child.exitCode !== null || this.#child.signalCode !== null)
      return;
    if (process.platform !== 'win32') {
      // Blood spawns the browser child in its own process group, so killing
      // only the driver would leave stalled browsers orphaned. The driver stays
      // in our group, so a runner which kills that group stops it as well.
      // Connected transports (e.g. Selenium) must survive driver exit so they
      // can clean up any late remote session on EOF.
      if (this.#browserPid && !this.#hasTransport) {
        try { process.kill(-this.#browserPid, 'SIGKILL'); } catch (error) {
          if (error?.code !== 'ESRCH') {
            try { process.kill(this.#browserPid, 'SIGKILL'); } catch {}
          }
        }
      }
    }
    this.#child.kill('SIGKILL');
  }

  // Give up on a driver which cannot answer in time.
  abort(error) { this.#fail(error); }

  #fail(error, { preserveChild = false } = {}) {
    if (this.#failure) {
      if (!preserveChild) {
        this.#killTree();
        this.#child.stdout?.destroy();
        this.#child.stderr?.destroy();
      }
      return;
    }
    this.#failure = error;
    for (const wake of [...this.#eventWaiters]) wake(error);
    this.#eventWaiters.clear();
    for (const reply of this.#routeStorage.values()) reply.reject(error);
    this.#routeStorage.clear();
    this.#onClose();
    this.#pending?.reject(error);
    this.#pending = undefined;
    if (preserveChild) {
      // Let the driver finish unwinding active.close() (profile/downloads cleanup).
      this.#child.stdin?.end();
      return;
    }
    this.#killTree();
    // Release inherited stdio handles so close() cannot hang on escaped descendants.
    this.#child.stdout?.destroy();
    this.#child.stderr?.destroy();
  }

  async close({abort = false} = {}) {
    this.#shutdownRequested = true;
    // Include time waiting for an unanswered request ahead of closeBrowser.
    const timeout = new Error('Blood driver shutdown timed out');
    let timer = setTimeout(() => this.#fail(timeout), 5000);
    try {
      await this.run(async () => {
        if (this.#failure)
          return;
        await this.send('closeBrowser', {value:abort ? 'abort' : ''});
        // Once the driver has acknowledged the command, let its bounded
        // eight-second browser shutdown finish before terminating it.
        if (process.platform === 'win32') {
          clearTimeout(timer);
          timer = setTimeout(() => this.#fail(timeout), 9000);
        }
        this.#child.stdin.end();
        if (await this.#exited !== 0)
          throw this.#failure;
      });
      if (this.#failure === timeout)
        throw timeout;
    } catch (error) {
      this.#fail(error);
      throw error;
    } finally {
      // A driver kept alive to clean up after its browser can stall as well.
      await this.#exited;
      clearTimeout(timer);
    }
  }
}
