import { resolveRoute } from './routes.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export class Driver {
  routes = new Map();
  pages = new Map();
  #inRoute = new AsyncLocalStorage();
  #routeStorage = new Map();
  #child;
  #exited;
  #onClose;
  #shutdownAcknowledged = false;
  #failure;
  #pending;
  #nextId = 1;
  #tail = Promise.resolve();

  constructor({ driverPath, executablePath, engine }, onClose) {
    this.engine = engine;
    this.#onClose = onClose;
    const env = { ...process.env, BLOOD_DRIVER_MODE: '1', BLOOD_ENGINE: engine };
    const key = engine.toUpperCase();
    if (executablePath !== undefined) {
      env[key] = executablePath;
    } else if (!env[key]) {
      const mac = process.platform === 'darwin';
      const binary = {
        chromium: 'chromium_headless_shell-1260/' + (mac ? 'chrome-headless-shell-mac-arm64' : 'chrome-headless-shell-linux64') + '/chrome-headless-shell',
        firefox: 'firefox-1589/firefox/' + (mac ? 'Nightly.app/Contents/MacOS/firefox' : 'firefox'),
        webkit: 'webkit-2413/pw_run.sh',
      }[engine];
      const local = fileURLToPath(new URL('../.reference/browsers/' + binary, import.meta.url));
      if (existsSync(local)) env[key] = local;
      else if (engine !== 'chromium') throw new Error('Missing ' + engine + ' executable. Set ' + key + ' or executablePath.');
    }
    const child = this.#child = spawn(driverPath || env.BLOOD_DRIVER || './form-test', [], {
      env, stdio: ['pipe', 'pipe', 'inherit'],
    });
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

  async ready() {
    await once(this.#child, 'spawn');
  }

  // Queue whole operations, including creation of an owned context and file reads.
  run(operation) {
    if (this.#inRoute.getStore()) return Promise.reject(new Error('Nested driver operations inside a route are unsupported'));
    const result = this.#tail.then(operation);
    this.#tail = result.catch(() => {});
    return result;
  }

  // Rule lists change immediately, including inside another handler. Queue
  // native enable/disable after the current command releases the pipe.
  updateRoutes(pages) {
    const sync = this.#inRoute.exit(() => this.run(async () => {
      for (const page of pages) await page._syncRoutes();
    }));
    if (!this.#inRoute.getStore()) return sync;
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
      const page = this.pages.get(response.page);
      const reply = result => this.#child.stdin.write(JSON.stringify(result) + '\n');
      try {
        if (!page && response.event === 'dialog') reply({id:response.id,accept:false});
        else page?._signal(response,reply);
      } catch (err) { pending.routeError = err; }
      return;
    }
    if (pending && response?.event === 'popup') {
      const opener = this.pages.get(response.opener);
      try {
        const popup = opener?._context._addPage(response.page, opener);
        if (popup) {
          popup.mainFrame()._url = response.url || 'about:blank';
          if (popup._bindingSetup)
            popup._bindingSetup.then(() => opener._emit('popup', popup), error => { opener._eventFailure = error; });
          else opener._emit('popup', popup);
        }
      } catch (err) { pending.routeError = err; }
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
      this.#handleRoute(response, pending).catch(error => this.#fail(error));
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
    const pollable = page && (pending.method === 'events' || pending.method.startsWith('handle.') ||
      (page._opener && pending.page === page._opener._id));
    const resumed = Promise.withResolvers();
    // A popup can be published before its first navigation is resumed.
    // Let the opener complete, but hold operations targeting that document.
    if (page?._opener && !page._generation && event.resource === 'document')
      page._initialRoute = resumed.promise;
    const state = {page, write, pollable, key:JSON.stringify([event.page,event.id]), tail:Promise.resolve()};
    const decision = this.#inRoute.run(state, () => resolveRoute(this.routes.get(event.page) || [], event, page, resumed.promise));
    let timer, deferred = false;
    try {
      // Pollable commands can return to the queue while the browser keeps a
      // request paused. A synchronous navigation still needs a direct reply.
      if (pollable) {
        const ready = await Promise.race([decision, new Promise(resolve => setImmediate(resolve))]);
        if (ready) return write(ready);
        deferred = true;
        write({action:'defer'});
      }
      const result = await Promise.race([
        decision,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Route callback timed out')), deferred ? 30000 : 5000);
          timer.unref();
        }),
      ]);
      await state.tail;
      if (!deferred) return write(result);
      await this.#resumeRoute(page, event.id, result);
    } catch (error) {
      if (!deferred) {
        pending.routeError = error;
        return write({action:'abort'});
      }
      if (!page.isClosed() && !page._closing) {
        page._eventFailure = error;
        await this.#resumeRoute(page, event.id, {action:'abort'}).catch(() => {});
      }
    } finally { state.done = true; resumed.resolve(); clearTimeout(timer); }
  }

  #resumeRoute(page, id, result) {
    return this.run(() => {
      if (page._closing || page.isClosed()) return;
      return this.send('network.resume', {context:page._context._id, page:page._id, value:JSON.stringify({id, ...result})});
    });
  }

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
