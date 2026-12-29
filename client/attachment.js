// Browsers with a default context: persistent profiles and CDP connections.
// Launch options shared with ordinary and server launches are checked here.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { arch, release, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAYWRIGHT_VERSION } from './api.js';
import { channelExecutable } from './channels.js';
import { TimeoutError } from './errors.js';
import { checkEndpoint, isLoopback, versionURL } from './cdp-endpoint.js';
import { driverProxy, launchProxy } from './proxy.js';
import { hooks } from './instrumentation.js';
import { openCertificateProxy } from './client-certificates.js';

const allowedSwitches = new Set([
  '--use-mock-keychain', '--password-store=basic',
  '--no-proxy-server', '--disable-web-security', '--test-third-party-cookie-phaseout', '--disable-http2', '--site-per-process', '--enable-features=WebMCP', '--disable-features=WebMCP',
  '--enable-features=IsolateSandboxedIframes',
  '--enable-features=AllowDevtoolsConnectedDiscard',
  '--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars',
  // Explicit container/CI sandbox opt-in (never enabled by default).
  '--no-sandbox', '--disable-setuid-sandbox', '--no-zygote',
  // Shared memory, GPU, and headless Linux switches.
  '--disable-dev-shm-usage', '--disable-gpu', '--disable-gpu-compositing',
  '--disable-software-rasterizer', '--enable-unsafe-swiftshader',
  '--headless=new', '--headless=old',
  // Standard Playwright/CI switches.
  '--disable-extensions', '--disable-background-networking', '--disable-default-apps',
  '--disable-sync', '--disable-translate', '--metrics-recording-only',
  '--mute-audio', '--no-first-run', '--no-default-browser-check',
  '--hide-scrollbars', '--single-process',
]);
const bloodAllowedSwitches = new Set([
  '--no-proxy-server', '--site-per-process', '--disable-extensions',
  '--enable-features=WebMCP', '--disable-features=WebMCP',
  '--enable-features=IsolateSandboxedIframes',
  '--enable-back-forward-cache', '--disable-back-forward-cache',
]);
const allowedUseGl = new Set(['angle', 'egl', 'swiftshader', 'swiftshader-webgl', 'desktop', 'disabled', 'osmesa', 'vulkan']);
const allowedUseAngle = new Set(['swiftshader', 'swiftshader-webgl', 'gl', 'gles', 'vulkan', 'd3d11', 'metal', 'default']);
const allowedColorProfiles = new Set(['srgb', 'scrgb-linear', 'display-p3-d65', 'generic-rgb', 'color-spin-gamma24', 'rec2020']);
const WINDOW_SIZE = /^--window-size=([1-9]\d{0,4}),([1-9]\d{0,4})$/;
const LANG_FLAG = /^--lang=[A-Za-z0-9_-]{1,35}$/;
const PORT = /^--remote-debugging-port=(\d{1,5})$/;
const PAGE_MEMORY_MB = /^--page-memory-mb=(\d{3,4})$/;

function isAllowedWindowSizeOrLang(arg) {
  const size = WINDOW_SIZE.exec(arg);
  if (size) {
    const w = Number(size[1]), h = Number(size[2]);
    return w >= 1 && w <= 16384 && h >= 1 && h <= 16384;
  }
  return LANG_FLAG.test(arg);
}

function isAllowedPageMemoryMb(arg) {
  const match = PAGE_MEMORY_MB.exec(arg);
  if (!match) return false;
  const mb = Number(match[1]);
  return mb >= 768 && mb <= 1536;
}

function isAllowedFlagValue(arg) {
  if (arg.startsWith('--use-gl=')) return allowedUseGl.has(arg.slice('--use-gl='.length));
  if (arg.startsWith('--use-angle=')) return allowedUseAngle.has(arg.slice('--use-angle='.length));
  if (arg.startsWith('--force-color-profile=')) return allowedColorProfiles.has(arg.slice('--force-color-profile='.length));
  return isAllowedWindowSizeOrLang(arg);
}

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

// The driver repeats this check. The sandbox stays enabled by default; callers
// may explicitly opt into standard Linux/CI/container switches (such as
// --no-sandbox) and --disable-web-security. Unknown or dangerous switches
// (such as --remote-debugging-address or --user-data-dir) are refused.
export function checkLaunchArgs(engine, args, persistent = false) {
  if (args === undefined || (Array.isArray(args) && !args.length)) return undefined;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw TypeError('args must be an array of strings');
  if (engine !== 'chromium' && engine !== 'blood') throw Error('Launch args are only supported in Chromium');
  if (engine === 'blood') {
    for (const arg of args) {
      if (!arg.startsWith('-')) throw Error('Arguments can not specify page to be opened: ' + arg);
      if (arg.startsWith('--user-data-dir'))
        throw Error("Pass userDataDir parameter to 'browserType.launchPersistentContext' instead of specifying '--user-data-dir' argument");
      if (arg.startsWith('--remote-debugging-pipe')) throw Error('Playwright manages remote debugging connection itself.');
      if (!bloodAllowedSwitches.has(arg) && !isAllowedWindowSizeOrLang(arg) && !localResolverRules(arg) &&
          !isAllowedPageMemoryMb(arg) && !/^--user-agent=[\x20-\x7e]+$/.test(arg))
        throw Error('Unsupported browser argument ' + arg);
    }
    return [...args];
  }
  const extensions = new Map();
  for (const arg of args) {
    const match = persistent && /^(--load-extension|--disable-extensions-except)=(.*)$/s.exec(arg);
    if (match) {
      const [, flag, paths] = match;
      if (extensions.has(flag) || paths.split(',').some(path =>
        !path.startsWith('/') || /[\0\r\n]/.test(path) || !statSync(join(path, 'manifest.json'), {throwIfNoEntry:false})?.isFile()))
        throw Error('Expected absolute unpacked extension directories for ' + flag);
      extensions.set(flag, paths);
      continue;
    }
    if (!arg.startsWith('-')) throw Error('Arguments can not specify page to be opened: ' + arg);
    if (arg.startsWith('--user-data-dir'))
      throw Error("Pass userDataDir parameter to 'browserType.launchPersistentContext' instead of specifying '--user-data-dir' argument");
    if (arg.startsWith('--remote-debugging-pipe')) throw Error('Playwright manages remote debugging connection itself.');
    if (!allowedSwitches.has(arg) && !isAllowedFlagValue(arg) && !localResolverRules(arg) && !/^--user-agent=[\x20-\x7e]+$/.test(arg) && !(Number(PORT.exec(arg)?.[1] ?? NaN) <= 65535))
      throw Error('Unsupported browser argument ' + arg);
  }
  if (extensions.get('--load-extension') !== extensions.get('--disable-extensions-except'))
    throw Error('Expected matching --load-extension and --disable-extensions-except paths');
  return [...args];
}

// Which default switches the caller wants removed: all of them (true), some
// of them, or none. Returns the setup fields for the driver.
export function ignoredDefaults(engine, ignored) {
  if (ignored === undefined || ignored === false) return {};
  if (ignored !== true && (!Array.isArray(ignored) || ignored.some(arg => typeof arg !== 'string')))
    throw TypeError('ignoreDefaultArgs must be a boolean or an array of strings');
  if (ignored !== true && !ignored.length) return {};
  if (engine !== 'chromium') throw Error('ignoreDefaultArgs is only supported in Chromium');
  const showScrollbars = ignored === true || ignored.includes('--hide-scrollbars');
  return {showScrollbars, ...(ignored === true ? {ignoreAllDefaultArgs:true} : {ignoreDefaultArgs:[...ignored]})};
}

export async function runBeforeLaunch(options, action, executable = '') {
  const hook = process.env.BLOOD_UPSTREAM_REFERENCE === '1' && typeof options?.__testHookBeforeCreateBrowser === 'function'
    ? options.__testHookBeforeCreateBrowser : undefined;
  const timeout = checkTimeout(options?.timeout);
  const annotate = error => {
    if (error && typeof error.message === 'string' && !error.message.includes('<launching>')) {
      error.message = `${error.message}\n<launching> ${executable || 'browser'}\n<launched> pid=0\nBrowser logs:\n`;
    }
    return error;
  };
  let timedOut = false;
  const work = async () => {
    if (options?.executablePath && !options.driverPath && !existsSync(options.executablePath))
      throw annotate(Error(`Failed to launch: Error: spawn ENOENT ${options.executablePath}`));
    if (hook) await hook();
    if (timedOut) return;
    return action();
  };
  if (!timeout) {
    try { return await work(); }
    catch (error) { throw annotate(error); }
  }
  let timer;
  try {
    return await Promise.race([
      work(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(annotate(new TimeoutError(`Timeout ${timeout}ms exceeded.`)));
        }, timeout);
      }),
    ]);
  } catch (error) {
    throw annotate(error);
  } finally {
    clearTimeout(timer);
  }
}

export function checkLaunchOnly(options) {
  if (options?.port !== undefined) throw Error('Cannot specify a port without launching as a server.');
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
      let announced, timer;
      if (driver.debuggingEndpoint) {
        try {
          announced = await Promise.race([driver.debuggingEndpoint,
            new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
        } finally { clearTimeout(timer); }
      }
      const [port, path] = announced ?? (await driver.run(() => driver.send('browser.port'))).split('\n');
      const socket = await discover('http://127.0.0.1:' + port, {}, 5000);
      if (new URL(socket).pathname !== path) throw Error('Debugging port ' + port + ' belongs to another browser');
      browser._cdp = {endpoint:socket, headers:{}};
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

export function adoptPages(browser, context) {
  const driver = browser._driver;
  driver.adoptPage = ({page:id, url}) => {
    const page = context._addPage(id);
    page.mainFrame()._url = url || 'about:blank';
    driver.run(() => page.isClosed() || context._preparePage(page)).catch(error => { page._eventFailure = error; });
  };
  for (const page of driver.earlyPages?.splice(0) ?? []) driver.adoptPage(page);
}

export function checkTimeout(timeout = 30000) {
  if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
  return timeout;
}

// Startup has no page yet which could report a late failure.
export async function within(browser, timeout, label, operation, limit = timeout) {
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
  const merged = {...type._playwright?._defaultLaunchOptions, ...hooks.launchDefaults?.(), ...options};
  if (type.name() === 'chromium' && ['chromium', 'chrome-for-testing'].includes(merged.channel) &&
      !merged.executablePath && process.env.BLOOD_CHROMIUM_FULL)
    merged.executablePath = process.env.BLOOD_CHROMIUM_FULL;
  if (merged.headless === false) {
    const env = merged.env ?? process.env;
    if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY)
      throw Error('Looks like you launched a headed browser without having a XServer running. Use headless mode or run with xvfb-run.');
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
  if (options.channel === 'msedge' && !options.executablePath)
    options = {...options, executablePath:channelExecutable(engine, options.channel)};
  if (engine !== 'chromium' && engine !== 'firefox') throw Error('launchPersistentContext is only supported in Chromium and Firefox');
  checkLaunchOnly(options);
  if (typeof userDataDir !== 'string')
    throw TypeError("userDataDir: expected string, got " + typeof userDataDir +
      ". Pass userDataDir parameter to 'browserType.launchPersistentContext' (an empty string for a temporary profile)");
  const timeout = checkTimeout(options.timeout);
  let initialUrl;
  let rawArgs = options.args;
  if (options.ignoreDefaultArgs === true && Array.isArray(rawArgs)) {
    const rest = [];
    for (const arg of rawArgs) {
      if (/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/.test(arg)) initialUrl = arg;
      else rest.push(arg);
    }
    rawArgs = rest;
  }
  const args = checkLaunchArgs(engine, rawArgs, true) ?? [];
  if (args.some(arg => arg.startsWith('--load-extension=')) &&
      basename(options.executablePath ?? type.executablePath()).includes('headless-shell'))
    throw Error('Extensions require full Chromium. Set CHROMIUM or executablePath to a Chrome for Testing build.');
  const ignored = ignoredDefaults(engine, options.ignoreDefaultArgs);
  const proxy = launchProxy(options.proxy);
  await requireFreePort(args);
  const profile = checkProfile(userDataDir);
  // The default context takes its proxy from the launch arguments. Without it,
  // no one would check the servers.
  if (options.clientCertificates?.length && args.includes('--no-proxy-server'))
    throw Error('clientCertificates cannot be used with --no-proxy-server');
  const certificates = await openCertificateProxy({...options, proxy}, undefined);
  try { return await runBeforeLaunch(options, async () => {
    const browser = new Browser(type, {...options, proxy, engine,
      setup:{args, profile, persistent:true, ...(options.headless === false && {headed:true}), ...ignored, proxy:certificates?.settings(engine) ?? driverProxy(proxy)}});
    return within(browser, timeout, 'launchPersistentContext', async () => {
      await browser._driver.ready();
      const context = await browser._attachContext(options, undefined, certificates);
      adoptPages(browser, context);
      await watchBrowser(browser, args);
      installCloseHook(browser, options);
      if (initialUrl && context.pages()[0]) await context.pages()[0].goto(initialUrl);
      return context;
    });
  }); } catch (error) {
    certificates?.close();
    throw error;
  }
}

// HTTP_PROXY applies to discovery as in Playwright, with NO_PROXY exceptions.
// The endpoint is on loopback, so only use a proxy on loopback as well.
function environmentProxy(url) {
  if (url.protocol !== 'http:') return undefined;
  const read = name => process.env[name.toLowerCase()] || process.env[name];
  const value = read('HTTP_PROXY') || read('ALL_PROXY');
  if (!value) return undefined;
  const excluded = (read('NO_PROXY') ?? '').split(/[\s,]+/).filter(Boolean).some(rule => {
    const [, host, port] = /^(.*?)(?::(\d+))?$/.exec(rule.toLowerCase());
    if (port && port !== url.port) return false;
    return host === '*' || url.hostname === host || url.hostname.endsWith(host.replace(/^\*?\.?/, '.'));
  });
  const proxy = URL.parse(value.includes('://') ? value : 'http://' + value);
  return !excluded && proxy?.protocol === 'http:' && isLoopback(proxy.hostname) ? proxy : undefined;
}

// One fresh connection without redirects. A pooled one may be stale.
function getText(url, headers, timeout) {
  return new Promise((resolve, reject) => {
    const signal = timeout ? AbortSignal.timeout(timeout) : undefined;
    const proxy = environmentProxy(url);
    const target = proxy ? {host:proxy.hostname.replace(/^\[|\]$/g, ''), port:proxy.port || 80, path:url.href, setHost:false} : url;
    const login = proxy?.username ? {'Proxy-Authorization':'Basic ' +
      Buffer.from(decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)).toString('base64')} : {};
    const options = {headers:{...(proxy && {Host:url.host}), ...login, ...headers}, agent:false, signal};
    const request = (url.protocol === 'https:' ? https : http).get(...(proxy ? [{...target, ...options}] : [target, options]), response => {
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

// A browser which the caller names by its profile writes its own endpoint
// there. The rule for profiles applies: only temporary ones are ever read.
function profileEndpoint(endpoint) {
  let channel = endpoint, directory;
  if (endpoint.startsWith('remote-debugging://')) {
    const url = new URL(endpoint);
    channel = url.hostname;
    directory = url.searchParams.get('userDataDir') ?? undefined;
  }
  if (!['chrome', 'chromium'].includes(channel)) throw Error('connectOverCDP: Unsupported browser channel ' + channel);
  if (!directory) {
    if (process.platform !== 'linux') throw Error('connectOverCDP: Give the profile in the URL: remote-debugging://' + channel + '?userDataDir=<path>');
    const {CHROME_USER_DATA_DIR, CHROME_CONFIG_HOME, XDG_CONFIG_HOME} = process.env;
    const config = CHROME_CONFIG_HOME || XDG_CONFIG_HOME;
    directory = CHROME_USER_DATA_DIR || (config && join(config, channel === 'chrome' ? 'google-chrome' : 'chromium'));
    if (!directory) throw Error('connectOverCDP: The default profile of ' + channel + ' is not available. Set CHROME_USER_DATA_DIR to a temporary profile');
  }
  let profile;
  try { profile = realpathSync(directory); }
  catch (cause) { throw Error('connectOverCDP: Could not find the profile of ' + channel + ' at ' + directory, {cause}); }
  if (!profile.startsWith(realpathSync(tmpdir()) + sep))
    throw Error('connectOverCDP only supports temporary profiles inside ' + tmpdir());
  let text;
  try { text = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8'); }
  catch (cause) { throw Error('Could not connect to ' + channel + ': DevToolsActivePort file not found in ' + directory, {cause}); }
  const [, port, path] = /^(\d{1,5})\n(\/devtools\/browser\/[\w-]+)\s*$/.exec(text) ?? [];
  if (!port) throw Error('Could not connect to ' + channel + ': invalid DevToolsActivePort file in ' + directory);
  return 'ws://127.0.0.1:' + port + path;
}

async function discover(endpoint, headers, timeout) {
  if (endpoint === 'chrome' || endpoint === 'chromium' || endpoint.startsWith('remote-debugging://')) endpoint = profileEndpoint(endpoint);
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

let ownUserAgent;
export function defaultUserAgent() {
  if (ownUserAgent) return ownUserAgent;
  let system = 'unknown unknown';
  try {
    if (process.platform === 'linux') {
      const fields = Object.fromEntries(readFileSync('/etc/os-release', 'utf8').split('\n')
        .map(line => line.match(/^(\w+)="?(.*?)"?$/)?.slice(1)).filter(Boolean));
      system = `${fields.ID || 'linux'} ${fields.VERSION_ID || 'unknown'}`;
    } else if (process.platform === 'darwin') {
      const version = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
      system = `macOS ${version.trim().split('.').slice(0, 2).join('.')}`;
    } else if (process.platform === 'win32') {
      system = `windows ${release().split('.').slice(0, 2).join('.')}`;
    }
  } catch {}
  const node = process.versions.node.split('.').slice(0, 2).join('.');
  return ownUserAgent = `Playwright/${PLAYWRIGHT_VERSION} (${arch()}; ${system}) node/${node}${process.env.CI ? ' CI/1' : ''}`;
}

// Only the Android bridge supplies launch-time settings for its own default context.
export const androidContextOptions = Symbol('androidContextOptions');

export async function connect(Browser, type, endpoint, options = {}) {
  const engine = type.name();
  if (engine === 'firefox') throw Error('Connecting over CDP is only supported in Chromium and WebKit.');
  if (engine !== 'chromium') throw Error('Connecting over CDP is only supported in Chromium by this driver.');
  const custom = typeof endpoint?.send === 'function' ? endpoint : undefined;
  if (custom && typeof custom.close !== 'function') throw TypeError('transport.close: expected function, got ' + typeof custom.close);
  if (typeof endpoint === 'object' && endpoint && !custom) {
    options = endpoint;
    endpoint = options.endpointURL ?? options.wsEndpoint;
  }
  if (!custom && typeof endpoint !== 'string') throw TypeError('connectOverCDP requires an endpoint URL or a transport');
  if (options.proxy !== undefined) throw Error('connectOverCDP does not support a proxy. Pass it to launch() or newContext()');
  if (options.isLocal !== undefined && typeof options.isLocal !== 'boolean')
    throw TypeError('isLocal: expected boolean, got ' + typeof options.isLocal);
  const timeout = checkTimeout(options.timeout);
  const maxPageAttachTime = checkTimeout(options.maxPageAttachTime ?? 5000);
  const headers = {'User-Agent':defaultUserAgent()};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (typeof value !== 'string') throw TypeError('Expected a string value for header ' + name);
    if (name.toLowerCase() === 'user-agent') delete headers['User-Agent'];
    headers[name] = value;
  }
  const started = performance.now();
  const extension = process.env.BLOOD_UPSTREAM_REFERENCE === '1' && options._referenceExtension;
  // The driver runs in another process. Reach the caller's transport through a
  // private local socket which accepts this one connection.
  const bridge = custom ? await (await import('./browser-server.js')).serveTransport(custom) : undefined;
  const socket = extension ? undefined : bridge?.endpoint ?? await discover(endpoint, headers, timeout);
  let ownedArtifactsDir;
  let artifactsDir = options.artifactsDir;
  if (!artifactsDir) {
    ownedArtifactsDir = mkdtempSync(join(tmpdir(), 'playwright-artifacts-'));
    artifactsDir = ownedArtifactsDir;
  }
  const tracesDir = options.tracesDir || artifactsDir;
  let cleaned = false;
  const cleanupArtifacts = () => {
    if (cleaned || !ownedArtifactsDir) return;
    cleaned = true;
    try { rmSync(ownedArtifactsDir, {recursive:true, force:true, maxRetries:5}); } catch {}
  };
  // Trace files are only of use in a directory which the caller knows.
  const liveTraces = options.tracesDir || options.artifactsDir;
  try {
    const browser = new Browser(type, {
      driverPath:options.driverPath, artifactsDir, logger:options.logger, engine,
      setup:{endpoint:socket, extension, headers, timeout, node:process.execPath, tracesDir:liveTraces && resolve(liveTraces),
        transport:fileURLToPath(new URL(extension ? '../tools/extension-transport.mjs' : bridge ? './browser-transport.js' : './cdp-transport.mjs', import.meta.url))},
    });
    browser._connected = true;
    if (bridge) browser.on('disconnected', () => { void bridge.close(); });
    else browser._cdp = {endpoint:socket, headers};
    browser._isBrowserCollocatedWithServer = options.isLocal === true;
    browser.options = {artifactsDir, tracesDir};
    browser.on('disconnected', cleanupArtifacts);
    // The helper applies the timeout to the handshake once it is running.
    await within(browser, timeout && timeout + 5000, 'connectOverCDP', async () => {
      await browser._driver.ready();
      await browser._driver.run(() => browser._driver.send('browser.connect'));
    }, timeout);
    const remaining = timeout && Math.max(1, timeout - (performance.now() - started));
    await within(browser, remaining, 'connectOverCDP', async () => {
      const android = options[androidContextOptions];
      const context = await browser._attachContext(android ?? {}, {
        noDefaults:options.noDefaults === true, maxPageAttachTime, ...(android && {android:true}),
      });
      adoptPages(browser, context);
      // Existing child frames are not announced. Report them as they are read.
      for (const page of context.pages()) page._refreshDocument().catch(() => {});
    }, timeout);
    await watchBrowser(browser);
    return browser;
  } catch (error) {
    cleanupArtifacts();
    await bridge?.close();
    throw error;
  }
}
