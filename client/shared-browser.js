// A client's view of a browser which it shares with other clients. The
// counterpart in the server is shared-relay.js.

// Options which a page's behavior depends on in every client. Storage state,
// recordings and credentials stay with the client that asked for them.
const SHARED_OPTIONS = ['acceptDownloads', 'baseURL', 'colorScheme', 'contrast', 'deviceScaleFactor', 'extraHTTPHeaders',
  'forcedColors', 'geolocation', 'hasTouch', 'ignoreHTTPSErrors', 'isMobile', 'javaScriptEnabled', 'locale', 'locateOnlyVisible',
  'offline', 'permissions', 'reducedMotion', 'screen', 'strictSelectors', 'timezoneId', 'userAgent', 'viewport'];

export const sharedOptions = (options = {}) =>
  Object.fromEntries(SHARED_OPTIONS.filter(name => options[name] !== undefined).map(name => [name, options[name]]));

export class SharedClient {
  #browser;
  #session;
  #tail = Promise.resolve();
  #viewports = new Map();

  constructor(browser, session) {
    this.#browser = browser;
    this.#session = session;
    session.on('Blood.contextCreated', ({id, settings}) => this.#queue(async () => {
      try { await browser._adoptContext(id, settings); }
      finally { await session.send('Blood.contextReady', {id}); }
    }));
    session.on('Blood.contextClosed', ({id}) => this.#queue(() => browser._driver.run(async () => {
      const context = browser._driver.contexts.get(id);
      if (!context || context.isClosed()) return;
      await browser._driver.send('browser.forgetContext', {value:id});
      context._didClose();
    })));
    session.on('Blood.viewportChanged', ({pages, size}) => {
      for (const id of pages) {
        const page = browser._driver.pages.get(id);
        if (page) this.#queue(() => page.isClosed() ? undefined : page._adoptViewport(size));
        else this.#viewports.set(id, size);
      }
    });
    session.on('Blood.clientLeft', () => this.#queue(() => browser._driver.run(() => browser._driver.send('browser.restoreEmulation'))));
  }

  // Events are handled in order. A closed browser ends the queue quietly.
  #queue(operation) {
    this.#tail = this.#tail.then(operation).catch(error => {
      if (!this.#browser.isClosed() && !this.#browser._closing) process.emitWarning('Shared browser: ' + error.message);
    });
  }

  async start(contexts, viewports = {}) {
    const browser = this.#browser, driver = browser._driver;
    driver.adoptPage = ({page:id, url, context}) => {
      const owner = driver.contexts.get(context);
      if (owner) this.#adopt(owner, id, url);
    };
    for (const {id, settings} of contexts) await browser._adoptContext(id, settings);
    await driver.run(async () => {
      const adopted = new Map();
      for (const {id, url, context, opener} of JSON.parse(await driver.send('browser.attachPages', {value:JSON.stringify(viewports)})))  {
        const owner = driver.contexts.get(context);
        if (!owner) continue;
        const page = owner._addPage(id, adopted.get(opener));
        page.mainFrame()._url = url || 'about:blank';
        adopted.set(id, page);
        await owner._preparePage(page);
        this.#applyViewport(page);
      }
    });
    // Child frames of existing pages are only known after asking for them.
    await Promise.all(browser.contexts().flatMap(context => context.pages()).map(page => page._refreshDocument().catch(() => {})));
    await this.#tail;
  }

  #adopt(context, id, url) {
    const page = context._addPage(id);
    page.mainFrame()._url = url || 'about:blank';
    this.#browser._driver.run(() => page.isClosed() || context._preparePage(page)).catch(error => { page._eventFailure = error; });
    this.#applyViewport(page);
  }
  #applyViewport(page) {
    const size = this.#viewports.get(page._id);
    if (!size) return;
    this.#viewports.delete(page._id);
    this.#queue(() => page.isClosed() ? undefined : page._adoptViewport(size));
  }

  async shareContext(context, options) {
    try { await this.#session.send('Blood.shareContext', {id:context._id, settings:sharedOptions(options)}); }
    catch (error) { await context.close().catch(() => {}); throw error; }
  }
  setViewport(page, size) { return this.#session.send('Blood.setViewport', {page:page._id, size}); }

  async leave() {
    let timer;
    try {
      await Promise.race([this.#session.send('Blood.leave').catch(() => {}),
        new Promise(resolve => { timer = setTimeout(resolve, 2500); })]);
    } finally { clearTimeout(timer); }
  }
  async acquire(name, owner, message) {
    const {acquired, fresh} = await this.#session.send('Blood.acquire', {name, ...this.#scope(owner)});
    if (!acquired) throw Error(message);
    return fresh;
  }
  async release(name, owner) {
    if (!owner.isClosed()) await this.#session.send('Blood.release', {name, ...this.#scope(owner)}).catch(() => {});
  }
  // Take a feature for the duration of start(), and keep it if that succeeds.
  async exclusively(name, owner, message, start) {
    await this.acquire(name, owner, message);
    try { return await start(); }
    catch (error) { await this.release(name, owner); throw error; }
  }
  onLeave(owner, key, expression) {
    return this.#session.send('Blood.onLeave', {key, expression, ...this.#scope(owner)});
  }
  #scope(owner) { return owner._context ? {page:owner._id} : {context:owner._id}; }
}
