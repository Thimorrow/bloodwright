import { resolveRoute } from './routes.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

// A conformance worker may own extra browsers launched by the spec itself.
// Do not retain browser objects in applications using the library directly.
export const fixtureBrowsers = process.env.BLOOD_UPSTREAM_REFERENCE === '1' ? new Set() : null;

function findExecutable(command) {
  const candidates = command.includes('/') ? [resolve(command)] :
    (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map(directory => resolve(directory, command));
  return candidates.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

export function browserExecutablePath(engine) {
  const configured = process.env[engine.toUpperCase()];
  if (configured) return findExecutable(configured) ?? configured;
  const mac = process.platform === 'darwin';
  const arm = process.arch === 'arm64';
  const platform = mac ? (arm ? 'mac-arm64' : 'mac-x64') : (arm ? 'linux-arm64' : 'linux64');
  const binary = {
    chromium: `chromium_headless_shell-1260/chrome-headless-shell-${platform}/chrome-headless-shell`,
    firefox: 'firefox-1589/firefox/' + (mac ? 'Nightly.app/Contents/MacOS/firefox' : 'firefox'),
    webkit: 'webkit-2413/pw_run.sh',
  }[engine];
  const local = fileURLToPath(new URL('../.reference/browsers/' + binary, import.meta.url));
  return findExecutable(local) ?? (engine === 'chromium' ? findExecutable('chromium') : undefined) ?? '';
}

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
  // Set by the first context with recordVideo.
  videos;
  #userAgent;
  #inRoute = new AsyncLocalStorage();
  #routeStorage = new Map();
  version = '';
  #blockingRoutes = 0;
  #child;
  #probeVersion;
  #exited;
  #onClose;
  #shutdownAcknowledged = false;
  #failure;
  #pending;
  #nextId = 1;
  #contentPrefix = '__blood_content_' + randomUUID() + '_';
  #contentSequence = 0;
  #tail = Promise.resolve();
  #eventReads = new WeakMap();
  #backgroundRead;

  // Delay once at the action boundary, outside the serialized transport.
  // Retried probes, event reads and route callbacks must keep making progress.
  async _doSlowMo() {
    if (this.slowMo) await new Promise(resolve => setTimeout(resolve, this.slowMo));
  }

  constructor({ driverPath, executablePath, engine, _referenceProxyPort, setup, slowMo = 0, firefoxUserPrefs, env: launchEnv }, onClose) {
    if (!Number.isFinite(slowMo) || slowMo < 0 || slowMo > 2147483647)
      throw new TypeError('slowMo must be a non-negative number of milliseconds up to 2147483647');
    this.slowMo = slowMo;
    this.engine = engine;
    this.#onClose = onClose;
    const env = { ...process.env, BLOOD_DRIVER_MODE: '1', BLOOD_ENGINE: engine };
    delete env.BLOOD_REFERENCE_PROXY_PORT;
    delete env.BLOOD_FIREFOX_PREFS;
    if (env.BLOOD_UPSTREAM_REFERENCE === '1' && _referenceProxyPort !== undefined)
      env.BLOOD_REFERENCE_PROXY_PORT = String(_referenceProxyPort);
    // Never inherit a profile, port or endpoint from the surrounding process.
    if (setup) env.BLOOD_BROWSER_SETUP = JSON.stringify(setup);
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
    const key = engine.toUpperCase();
    const executable = executablePath ?? browserExecutablePath(engine);
    if (executable || executablePath !== undefined) {
      env[key] = executable;
    } else if (engine !== 'chromium') {
      if (!driverPath && !env.BLOOD_DRIVER)
        throw new Error('Missing ' + engine + ' executable. Set ' + key + ' or executablePath.');
      env[key] = engine;
    }
    // Alternative drivers can be used without installing a browser.
    this.#probeVersion = !setup?.transport && Boolean(executable && findExecutable(executable));
    const child = this.#child = spawn(driverPath || env.BLOOD_DRIVER || './form-test', [], {
      env, stdio: ['pipe', 'pipe', engine === 'chromium' ? 'pipe' : 'inherit'],
    });
    // Chromium Headless Shell mirrors console.debug to stderr as well as
    // CDP. Keep genuine site logs and browser diagnostics visible.
    if (child.stderr) {
      const stderr = createInterface({input:child.stderr, crlfDelay:Infinity});
      stderr.on('line', line => {
        const sig = line.match(/Browser error: \w+ ended by signal (\d+)/);
        if (sig) this._browserSignal = Number(sig[1]);
        const code = line.match(/Browser error: \w+ exit code (\d+)/);
        if (code) this._browserExitCode = Number(code[1]);
        if (!line.includes(':INFO:CONSOLE:') || !line.includes(this.#contentPrefix))
          process.stderr.write(line + '\n');
      });
      stderr.on('error', error => this.#fail(error));
    }
    this.#exited = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(`Blood driver exited (${signal || code})`));
        resolve(code);
      });
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for (const stream of [child, child.stdin, lines])
      stream.on('error', error => this.#fail(error));
    lines.on('line', line => this.#receive(line));
    lines.on('close', () => {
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
      throw error;
    }
  }

  // Queue whole operations, including creation of an owned context and file reads.
  run(operation) {
    const route = this.#inRoute.getStore();
    // A deferred route no longer owns the pipe. Queue the operation behind
    // the current command without propagating the callback into its events.
    if (route?.pollable || route?.done) return this.detached(operation);
    if (route) return Promise.reject(new Error('Nested driver operations inside a synchronous route are unsupported'));
    const result = this.#tail.then(operation);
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
    if (Object.values(request).some(field => typeof field !== 'string'))
      throw new TypeError(`${method} requires string arguments`);
    this.#nextId++;
    const reply = Promise.withResolvers();
    this.#pending = { id, method, page, ...reply };
    const written = new Promise((resolve, reject) => {
      this.#child.stdin.write(JSON.stringify(request) + '\n', error => error ? reject(error) : resolve());
    });
    const [result] = await Promise.all([reply.promise, written]);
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
    if (pending && ['signal','dialog','filechooser'].includes(response?.event)) {
      if (response.serviceWorker && response.event === 'signal') {
        try { this.contexts.get(response.context)?._serviceWorkers?.signal(response); }
        catch (err) { pending.routeError = err; }
        return;
      }
      const page = this.pages.get(response.page);
      const reply = result => this.#child.stdin.write(JSON.stringify(result) + '\n');
      try {
        if (!page && response.event === 'dialog') reply({id:response.id,accept:false});
        else page?._signal(response,reply);
        if (response.name === 'crash' && pending.page === response.page && pending.method !== 'closePage')
          pending.routeError = Error('Page crashed');
      } catch (err) { pending.routeError = err; }
      return;
    }
    if (pending && (response?.event === 'video' || response?.event === 'frame')) {
      try { this.videos?.receive(response); } catch (err) { pending.routeError = err; }
      return;
    }
    if (pending && response?.event === 'cdp') {
      // A throwing listener must not fail an unrelated command.
      try { this.sessions.get(response.session)?._message(response); }
      catch (error) { queueMicrotask(() => { throw error; }); }
      return;
    }
    if (pending && response?.event === 'popup') {
      const opener = this.pages.get(response.opener);
      try {
        // Register immediately for interception and downloads. Publication
        // waits for the first main document, including a real about:blank.
        const context = this.pages.get(response.sibling)?._context;
        context?._addPage(response.page, opener ?? null, true, response.viewport);
      } catch (err) { pending.routeError = err; }
      return;
    }
    if (pending && response?.event === 'page') {
      // The default context may still be under construction.
      if (!this.adoptPage) (this.earlyPages ??= []).push(response);
      else try { this.adoptPage(response); } catch (err) { pending.routeError = err; }
      return;
    }
    if (pending && response?.event === 'document') {
      try { this.pages.get(response.page)?._document(JSON.parse(response.data)); }
      catch (err) { this.#fail(err); }
      return;
    }
    if (pending && response?.event === 'routeStorage') {
      const key = JSON.stringify([response.page, response.id]);
      const reply = this.#routeStorage.get(key);
      this.#routeStorage.delete(key);
      if (!reply) return this.#fail(Error('Unexpected route storage reply'));
      if (response.error) reply.reject(Error(response.error));
      else reply.resolve(response.value);
      return;
    }
    if (pending && response?.event === 'route') {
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
    const write = result => this.#child.stdin.write(JSON.stringify({id:event.id, ...result}) + '\n');
    // A stalled request stays paused in the browser without a decision.
    const decide = result => write(result.action === 'stall' ? {action:'defer'} : result);
    // A click can deliver a navigation request before mouse-up returns.
    // The caller may intentionally hold that route until the click resolves.
    // Chromium navigation is itself a pending task. Other requests can
    // arrive during any command (for example fill or a trace capture), so
    // their asynchronous decisions must also yield the pipe.
    const pollable = page && (this.engine === 'chromium' || pending.method === 'events' || pending.method === 'page.poll' ||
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
        pending.routeError = error;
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
    const write = result => this.#child.stdin.write(JSON.stringify({id:event.id, ...result}) + '\n');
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

  // Give up on a driver which cannot answer in time.
  abort(error) { this.#fail(error); }

  #fail(error) {
    if (this.#failure)
      return;
    this.#failure = error;
    for (const reply of this.#routeStorage.values()) reply.reject(error);
    this.#routeStorage.clear();
    this.#onClose();
    this.#pending?.reject(error);
    this.#pending = undefined;
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill('SIGKILL');
  }

  async close({abort = false} = {}) {
    // Include time waiting for an unanswered request ahead of closeBrowser.
    const timeout = new Error('Blood driver shutdown timed out');
    const timer = setTimeout(() => this.#fail(timeout), 5000);
    try {
      await this.run(async () => {
        if (this.#failure)
          return;
        await this.send('closeBrowser', {value:abort ? 'abort' : ''});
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
      clearTimeout(timer);
      await this.#exited;
    }
  }
}
