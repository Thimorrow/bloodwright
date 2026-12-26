// Browsers with a default context: persistent profiles and CDP connections.
import { once } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TimeoutError } from './errors.js';
import { checkEndpoint, versionURL } from './cdp-endpoint.js';
import { driverProxy, launchProxy } from './proxy.js';

const allowedSwitches = new Set(['--use-mock-keychain', '--password-store=basic',
  '--no-proxy-server', '--test-third-party-cookie-phaseout', '--site-per-process', '--enable-features=WebMCP',
  '--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars']);
const PORT = /^--remote-debugging-port=(\d{1,5})$/;

function localResolverRules(arg) {
  const prefix = '--host-resolver-rules=';
  if (!arg.startsWith(prefix)) return false;
  return arg.slice(prefix.length).split(', ').every(rule => {
    const parts = rule.split(' ');
    if (parts.length !== 3 || parts[0] !== 'MAP' || parts[2] !== '127.0.0.1') return false;
    const host = parts[1];
    return host.length <= 253 && /\.(test|example)$/.test(host) &&
      host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  });
}

// The driver repeats this check. It never passes on a switch which could
// weaken the sandbox, change web security or expose the port to a network.
export function checkLaunchArgs(engine, args) {
  if (args === undefined || (Array.isArray(args) && !args.length)) return undefined;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw TypeError('args must be an array of strings');
  if (engine !== 'chromium') throw Error('Launch args are only supported in Chromium');
  for (const arg of args) {
    if (!arg.startsWith('-')) throw Error('Arguments can not specify page to be opened: ' + arg);
    if (arg.startsWith('--user-data-dir')) throw Error('Pass the userDataDir parameter to launchPersistentContext() instead of ' + arg);
    if (!allowedSwitches.has(arg) && !localResolverRules(arg) && !(Number(PORT.exec(arg)?.[1] ?? NaN) <= 65535))
      throw Error('Unsupported browser argument ' + arg);
  }
  return [...args];
}

export function showScrollbars(engine, ignored) {
  if (ignored === undefined || ignored === false) return false;
  if (!Array.isArray(ignored) || ignored.some(arg => arg !== '--hide-scrollbars') ||
      (engine !== 'chromium' && ignored.length))
    throw Error('ignoreDefaultArgs only supports --hide-scrollbars in Chromium');
  return ignored.length > 0;
}

// Never share a port with a browser which is already running. Checking by
// binding does not send that browser a request.
export async function requireFreePort(args = []) {
  const port = Number(PORT.exec(args.findLast(arg => PORT.test(arg)))?.[1] ?? 0);
  if (!port) return;
  const server = createServer();
  try {
    server.listen({port, host:'127.0.0.1', exclusive:true});
    await once(server, 'listening');
  } catch (error) {
    throw Error('Debugging port ' + port + ' is not available: ' + error.code, {cause:error});
  }
  server.close();
  await once(server, 'close');
}

// Persistent profiles are test data. Keep everyday browser profiles out of
// reach, including through a symbolic link inside the temporary directory.
export function checkProfile(userDataDir) {
  if (typeof userDataDir !== 'string') throw TypeError('userDataDir must be a string');
  if (!userDataDir) return '';
  let existing = resolve(userDataDir);
  const missing = [];
  for (;;) {
    try { existing = realpathSync(existing); break; }
    catch (error) {
      if (error.code !== 'ENOENT' || dirname(existing) === existing) throw error;
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
  const profile = join(existing, ...missing);
  if (!profile.startsWith(realpathSync(tmpdir()) + sep))
    throw Error('launchPersistentContext only supports temporary profiles inside ' + tmpdir());
  mkdirSync(profile, {recursive:true, mode:0o700});
  return profile;
}

// A shared browser changes without a command from this client: other clients
// open pages, wait for every attached debugger, or end the browser.
export async function watchBrowser(browser, args = []) {
  const driver = browser._driver;
  const hasPort = args.some(arg => PORT.test(arg));
  if (hasPort) {
    try {
      const [port, path] = (await driver.run(() => driver.send('browser.port'))).split('\n');
      const socket = await discover('http://127.0.0.1:' + port, {}, 5000);
      if (new URL(socket).pathname !== path) throw Error('Debugging port ' + port + ' belongs to another browser');
    } catch (error) { await browser.close().catch(() => {}); throw error; }
  } else if (!browser._connected) return;
  (async () => {
    while (!browser.isClosed()) {
      await new Promise(resolve => setTimeout(resolve, 20));
      if (browser.isClosed() || browser._closing) return;
      try { await driver.run(() => browser._closing || driver.send('browser.poll')); }
      catch (error) {
        if (browser.isClosed() || /closed the debugging pipe|has been closed|I\/O error/.test(error.message)) throw error;
        // A late reply for a page which is gone does not end the connection.
        process.emitWarning('Browser event: ' + error.message);
      }
    }
  })().catch(() => {
    // Let the driver remove its temporary files before reporting the end.
    if (!browser.isClosed()) return browser.close().catch(() => {});
  });
}

function adoptPages(browser, context) {
  const driver = browser._driver;
  driver.adoptPage = ({page:id, url}) => {
    const page = context._addPage(id);
    page.mainFrame()._url = url || 'about:blank';
    driver.run(() => page.isClosed() || context._preparePage(page)).catch(error => { page._eventFailure = error; });
  };
  for (const page of driver.earlyPages?.splice(0) ?? []) driver.adoptPage(page);
}

function checkTimeout(timeout = 30000) {
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
  return timeout;
}

// Startup has no page yet which could report a late failure.
async function within(browser, timeout, label, operation, limit = timeout) {
  let timer;
  const expired = new Promise((_, reject) => {
    if (timeout) timer = setTimeout(() => {
      const error = new TimeoutError(label + ': Timeout ' + limit + 'ms exceeded.');
      browser._driver.abort(error);
      reject(error);
    }, timeout);
  });
  try { return await Promise.race([operation(), expired]); }
  catch (error) {
    await browser.close().catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
}

export function launchOptions(type, options) {
  const merged = {...type._playwright?._defaultLaunchOptions, ...options};
  if (merged.headless === false) {
    const env = merged.env ?? process.env;
    if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)
      throw Error('Looks like you launched a headed browser without having a XServer running. Use headless mode or run with xvfb-run.');
    throw Error('Headed mode is not supported by Playwright in Blood yet.');
  }
  return merged;
}

// Keep process termination and profile cleanup in Blood even when a
// conformance hook blocks the graceful shutdown indefinitely.
export function installCloseHook(browser, options) {
  if (process.env.BLOOD_UPSTREAM_REFERENCE !== '1' || !options.__testHookGracefullyClose) return;
  const {__testHookGracefullyClose:hook, __testHookBrowserCloseTimeout:timeout = 30000} = options;
  const driver = browser._driver;
  const close = driver.close.bind(driver);
  let closing;
  driver.close = settings => {
    if (settings?.abort || browser.isClosed()) return close(settings);
    return closing ??= gracefulClose();
  };

  async function gracefulClose() {
    let timer;
    let abort = true;
    try {
      abort = await Promise.race([
        Promise.resolve().then(hook).then(() => false),
        new Promise(resolve => { timer = setTimeout(() => resolve(true), timeout); }),
      ]);
    } finally {
      clearTimeout(timer);
      await close({abort});
    }
  }
}

export async function launchPersistent(Browser, type, userDataDir, options = {}) {
  const engine = type.name();
  if (engine !== 'chromium') throw Error('launchPersistentContext is only supported in Chromium');
  const timeout = checkTimeout(options.timeout);
  const args = checkLaunchArgs(engine, options.args) ?? [];
  const visible = showScrollbars(engine, options.ignoreDefaultArgs);
  const proxy = launchProxy(options.proxy);
  await requireFreePort(args);
  const profile = checkProfile(userDataDir);
  const browser = new Browser(type, {...options, proxy, engine, setup:{args, profile, persistent:true, showScrollbars:visible, proxy:driverProxy(proxy)}});
  return within(browser, timeout, 'launchPersistentContext', async () => {
    await browser._driver.ready();
    const context = await browser._attachContext(options);
    adoptPages(browser, context);
    await watchBrowser(browser, args);
    installCloseHook(browser, options);
    return context;
  });
}

// One fresh connection without a proxy or redirects. A pooled one may be stale.
function getText(url, headers, timeout) {
  return new Promise((resolve, reject) => {
    const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
    const request = (url.protocol === 'https:' ? https : http).get(url, {headers, agent:false, signal}, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        body += chunk;
        if (body.length > 1048576) request.destroy(Error('Response is too large'));
      });
      response.on('end', () => resolve({status:response.statusCode, body}));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

async function discover(endpoint, headers, timeout) {
  const url = checkEndpoint(endpoint, ['http:', 'https:', 'ws:', 'wss:']);
  if (url.protocol.startsWith('ws')) return url.href;
  const target = versionURL(url);
  let response;
  try { response = await getText(target, headers, timeout); }
  catch (error) {
    if (error.name === 'AbortError') throw new TimeoutError('connectOverCDP: Timeout ' + timeout + 'ms exceeded.');
    throw Error('connectOverCDP: Could not connect to ' + target + ': ' + (error.message || error.code), {cause:error});
  }
  if (response.status !== 200)
    throw Error('connectOverCDP: Unexpected status ' + response.status + ' when connecting to ' + target + '.\nThis does not look like a DevTools server, try connecting via ws://.');
  return checkEndpoint(JSON.parse(response.body).webSocketDebuggerUrl, ['ws:', 'wss:']).href;
}

export async function connect(Browser, type, endpoint, options = {}) {
  const engine = type.name();
  if (engine !== 'chromium') throw Error('Connecting over CDP is only supported in Chromium.');
  if (typeof endpoint?.send === 'function') throw TypeError('connectOverCDP requires an endpoint URL. Custom transports are not supported');
  if (typeof endpoint === 'object' && endpoint) {
    options = endpoint;
    endpoint = options.endpointURL ?? options.wsEndpoint;
  }
  if (typeof endpoint !== 'string') throw TypeError('connectOverCDP requires an endpoint URL');
  if (options.proxy !== undefined) throw Error('connectOverCDP does not support a proxy. Pass it to launch() or newContext()');
  const timeout = checkTimeout(options.timeout);
  const maxPageAttachTime = checkTimeout(options.maxPageAttachTime ?? 5000);
  const headers = {'User-Agent':'Playwright-Blood/0.1'};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (typeof value !== 'string') throw TypeError('Expected a string value for header ' + name);
    if (name.toLowerCase() === 'user-agent') delete headers['User-Agent'];
    headers[name] = value;
  }
  const started = performance.now();
  const socket = await discover(endpoint, headers, timeout);
  const browser = new Browser(type, {
    driverPath:options.driverPath, artifactsDir:options.artifactsDir, logger:options.logger, engine,
    setup:{endpoint:socket, headers, timeout, node:process.execPath, transport:fileURLToPath(new URL('./cdp-transport.mjs', import.meta.url))},
  });
  browser._connected = true;
  // The helper applies the timeout to the handshake once it is running.
  await within(browser, timeout && timeout + 5000, 'connectOverCDP', async () => {
    await browser._driver.ready();
    await browser._driver.run(() => browser._driver.send('browser.connect'));
  }, timeout);
  const remaining = timeout && Math.max(1, timeout - (performance.now() - started));
  await within(browser, remaining, 'connectOverCDP', async () => {
    const context = await browser._attachContext({}, {noDefaults:options.noDefaults === true, maxPageAttachTime});
    adoptPages(browser, context);
  }, timeout);
  await watchBrowser(browser);
  return browser;
}
