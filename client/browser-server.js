// BrowserServer, browserType.connect() and browser.bind().
//
// The server relays one WebSocket per client to its own connection to
// Chromium: a socket on the debugging port, or, for a browser which only has
// the private pipe, a browser session multiplexed through the Blood driver.
// A client is an ordinary CDP client of the Blood driver, so it has its own
// contexts, which Chromium disposes when it leaves.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { constants as osConstants, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lookup } from 'node:dns/promises';
import { PLAYWRIGHT_VERSION } from './api.js';
import { checkEndpoint, isLoopback } from './cdp-endpoint.js';
import { adoptPages, checkTimeout, defaultUserAgent, within, watchBrowser } from './attachment.js';
import { SharedClient, sharedOptions } from './shared-browser.js';
import { SharedBrowser, describeServer } from './shared-relay.js';
import { channelOf, dial, dialExposed, hostMatcher, isTunnelMessage, socksServer } from './socks.js';
import { serveDashboard } from './cli/dashboard-browser.js';
import { registryDirectory, version } from './cli/registry.js';
import { TimeoutError } from './errors.js';

import { acceptKey, WebSocketPeer } from './browser-transport.js';
export { WebSocketPeer };

// ------------------------------------------------------------------ Server

const hostName = value => /^(\[[^\]]*\]|[^:]*)(:\d*)?$/.exec(value ?? '')?.[1]?.toLowerCase();

function refuse(socket, status, text, body = text) {
  socket.on('error', () => {});
  socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

// Clients name their version in the User-Agent header. Others are not checked.
function versionMismatch(userAgent, server) {
  const client = /^Playwright\/(\d+\.\d+)/.exec(userAgent ?? '')?.[1];
  const expected = server.split('.').slice(0, 2).join('.');
  if (!client || client === expected) return;
  return 'Playwright version mismatch:\n  - server version: v' + expected + '\n  - client version: v' + client +
    '\n\nUse the same version on both sides.';
}

function checkServerOptions({host = '127.0.0.1', port = 0, wsPath, allowedHosts}) {
  if (typeof host !== 'string' || !host) throw TypeError('host must be a non-empty string');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw TypeError('port must be an integer from 0 to 65535');
  if (wsPath !== undefined && typeof wsPath !== 'string') throw TypeError('wsPath must be a string');
  if (allowedHosts !== undefined && (!Array.isArray(allowedHosts) || allowedHosts.some(item => typeof item !== 'string')))
    throw TypeError('allowedHosts must be an array of strings');
}

// Listen on a loopback port, or on a Unix socket when pipe is set. The random
// path is the secret of a TCP server: nothing else reveals it.
export async function listen(open, {host = '127.0.0.1', port = 0, wsPath, allowedHosts, pipe = false, localClientsOnly = false, atCapacity, version:serverVersion}) {
  const path = '/' + (wsPath === undefined ? randomBytes(16).toString('hex') : wsPath.replace(/^\/+/, ''));
  const loopback = isLoopback(host === '::1' ? '[::1]' : host);
  const allowed = allowedHosts?.map(item => item.toLowerCase());
  const guid = randomUUID();
  const extra = (process.env.PLAYWRIGHT_TEST === '1' ? process.env.PWTEST_SERVER_WS_HEADERS ?? '' : '')
    .split('\r\n').filter(line => /^x-playwright-(debug-log|attachment): [ -~]*$/i.test(line));
  const peers = new Set();
  const server = http.createServer((request, response) => {
    response.writeHead(404).end();
  });

  server.on('upgrade', (request, socket, head) => {
    if (localClientsOnly && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(socket.remoteAddress))
      return refuse(socket, 403, 'Forbidden');
    if (!pipe) {
      // A browser page always sends Origin. No page may drive this browser.
      if (request.headers.origin !== undefined) return refuse(socket, 403, 'Forbidden');
      // An explicitly public server is reached under names we cannot know.
      const header = request.headers.host?.toLowerCase();
      const ok = allowed ? allowed.includes(header) :
        !loopback || isLoopback(hostName(header) ?? '');
      if (!ok) return refuse(socket, 403, 'Forbidden');
    }
    const key = request.headers['sec-websocket-key'];
    if (request.url !== (pipe ? '/' : path) || !key || request.headers['sec-websocket-version'] !== '13' ||
        request.headers.upgrade?.toLowerCase() !== 'websocket') return refuse(socket, 400, 'Bad Request');
    const mismatch = serverVersion && versionMismatch(request.headers['user-agent'], serverVersion);
    if (mismatch) return refuse(socket, 428, 'Precondition Required', mismatch);
    // Reject before upgrading so the first CDP write cannot race the close frame.
    if (atCapacity?.()) return refuse(socket, 503, 'Too many connections');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n' +
      ['x-blood-browser-id: ' + guid, ...extra, '', ''].join('\r\n'));
    relay(new WebSocketPeer(socket, {head}), open, peers, request.headers);
  });

  let directory, endpoint;
  if (pipe) {
    directory = await mkdtemp(join(tmpdir(), 'bw-'));
    endpoint = join(directory, 'browser-' + randomBytes(8).toString('hex') + '.sock');
    if (process.platform === 'win32') endpoint = '\\\\.\\pipe\\browser-' + randomUUID();
    else if (Buffer.byteLength(endpoint) >= 103) {
      await rm(directory, {recursive:true, force:true});
      directory = await mkdtemp('/tmp/bw-');
      endpoint = join(directory, 'browser-' + randomBytes(8).toString('hex') + '.sock');
    }
  }
  try {
    if (pipe) server.listen(endpoint);
    else server.listen({port, host:host === '[::1]' ? '::1' : host});
    await once(server, 'listening');
  } catch (error) {
    if (directory) await rm(directory, {recursive:true, force:true});
    throw error;
  }
  if (!pipe) {
    const {address, family, port:bound} = server.address();
    endpoint = 'ws://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + bound + path;
  }

  let closing;
  return {
    endpoint,
    close: () => closing ??= (async () => {
      const closed = new Promise(resolve => server.close(resolve));
      for (const peer of peers) peer.close(1001, 'Browser server closed');
      server.closeAllConnections();
      await closed;
      if (directory) await rm(directory, {recursive:true, force:true});
    })(),
  };
}

// An upstream takes the callbacks for one client and returns send() and close().
export function socketUpstream({endpoint, headers}) {
  return (deliver, closed) => {
    let queue = [];
    const socket = new WebSocket(endpoint, {headers});
    socket.onopen = () => {
      for (const message of queue) socket.send(message);
      queue = undefined;
    };
    socket.onmessage = ({data}) => deliver(typeof data === 'string' ? data : Buffer.from(data).toString());
    socket.onerror = () => {};
    socket.onclose = () => closed();
    return {
      send(text) {
        if (queue) queue.push(text);
        else if (socket.readyState === WebSocket.OPEN) socket.send(text);
      },
      close: () => socket.close(),
    };
  };
}

// A second client of the private pipe. Nothing new listens in the browser.
function pipeUpstream(driver) {
  return (deliver, closed) => {
    const sessions = new Set();
    let root, finished = false;
    const command = (method, args) => driver.detached(() => driver.send(method, args));
    const forget = id => {
      if (!sessions.delete(id)) return;
      driver.sessions.delete(id);
      command('browser.relay', {value:JSON.stringify({session:id, forget:true})}).catch(() => {});
    };
    // The driver routes session events by this table. See coverage.js.
    const register = id => {
      sessions.add(id);
      driver.sessions.set(id, {
        _active:() => false, _fail() {}, _didClose:() => closed(),
        _message({id:token, result, error, method, params, closed:detached}) {
          if (finished) return;
          if (detached) return id === root ? closed() : forget(id);
          if (method === 'Target.attachedToTarget') register(params.sessionId);
          const sessionId = id === root ? undefined : id;
          deliver(JSON.stringify(token === undefined ? {method, params, sessionId} :
            {id:Number(token), sessionId, result, error:error === undefined ? undefined : {code:-32000, message:error}}));
          if (method === 'Target.detachedFromTarget') forget(params.sessionId);
        },
      });
    };
    const ready = command('cdp.attachBrowser').then(async id => {
      root = id;
      register(id);
      // Read the pipe while this client is connected, also between commands of the owner.
      let idle = 0;
      (async () => {
        while (!finished) {
          if (await command('cdp.poll')) idle = 0;
          else await new Promise(resolve => setTimeout(resolve, Math.min(++idle, 10)));
        }
      })().catch(() => closed());
    });
    ready.catch(() => closed());
    return {
      send(text) {
        const {id, method, params = {}, sessionId} = JSON.parse(text);
        if (!Number.isSafeInteger(id) || typeof method !== 'string') return closed();
        ready.then(() => command('browser.relay', {value:JSON.stringify(
          {session:sessionId ?? root, token:String(id), method, params:JSON.stringify(params)})}))
          .catch(error => { if (!finished) deliver(JSON.stringify({id, sessionId, error:{code:-32000, message:error.message}})); });
      },
      close() {
        finished = true;
        ready.then(async () => {
          for (const id of [...sessions]) if (id !== root) forget(id);
          driver.sessions.delete(root);
          await command('cdp.detach', {selector:root});
        }).catch(() => {});
      },
    };
  };
}

// A client which attaches to the owner's pages asks for the default context.
// Answer with the owner's first context, or with none if it has no context.
function shareContexts(open, browser) {
  return (deliver, closed) => {
    const asked = new Set();
    const upstream = open(text => {
      if (asked.size) {
        const message = JSON.parse(text);
        if (message.sessionId === undefined && asked.delete(message.id) && message.result) {
          message.result.defaultBrowserContextId = browser.contexts()[0]?._id ?? '';
          text = JSON.stringify(message);
        }
      }
      deliver(text);
    }, closed);
    return {
      send(text) {
        if (text.includes('Target.getBrowserContexts')) {
          const {id, method, sessionId} = JSON.parse(text);
          if (method === 'Target.getBrowserContexts' && sessionId === undefined) asked.add(id);
        }
        upstream.send(text);
      },
      close:() => upstream.close(),
    };
  };
}

function relay(peer, open, peers, headers) {
  peers.add(peer);
  const upstream = open(message => peer.send(message), (code = 1001, reason = 'Browser closed') => peer.close(code, reason), {peer, headers});
  peer.on('message', message => {
    if (isTunnelMessage(message)) return upstream.tunnel ? upstream.tunnel(message) : peer.close(1003, 'Invalid message');
    let parsed;
    try { parsed = JSON.parse(message); } catch {}
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return peer.close(1003, 'Invalid message');
    upstream.send(message);
  });
  peer.on('close', () => {
    peers.delete(peer);
    upstream.close();
  });
}

// connectOverCDP() with a transport object of the caller's own.
export async function serveTransport(transport) {
  let used = false;
  return listen((deliver, closed) => {
    if (used) { closed(); return {send() {}, close() {}}; }
    used = true;
    transport.onmessage = message => deliver(JSON.stringify(message));
    transport.onclose = reason => closed(1001, Buffer.from(String(reason || 'Transport closed')).subarray(0, 120).toString());
    return {
      send:text => transport.send(JSON.parse(text)),
      close() { transport.onmessage = transport.onclose = undefined; transport.close(); },
    };
  }, {pipe:true});
}

// ---------------------------------------------------------------- bind()

const bindings = new WeakMap();
const owners = new Map();
export const bindingOwner = endpoint => owners.get(endpoint)?.deref();

export async function bind(browser, title, options = {}) {
  if (typeof title !== 'string') throw TypeError('title must be a string');
  checkServerOptions(options);
  if (bindings.has(browser)) throw Error('Browser is already bound');
  if (!browser.isConnected()) throw Error('Target page, context or browser has been closed');
  // The isolated page fixture uses public page operations on all engines.
  // The regular server still relies on Chromium's debugging protocol.
  const fixture = process.env.BLOOD_UPSTREAM_REFERENCE === '1' && typeof browser._bindFixturePages === 'function';
  if (!fixture && browser.browserType().name() !== 'chromium') throw Error('browser.bind is only supported in Chromium');
  const binding = {};
  bindings.set(browser, binding);
  binding.ready = (async () => {
    if (fixture) {
      binding.server = await browser._bindFixturePages(options);
      return {endpoint:binding.server.endpoint};
    }
    const {host, port, wsPath, workspaceDir, metadata} = options;
    const upstream = browser._cdp ? socketUpstream(browser._cdp) : pipeUpstream(browser._driver);
    binding.server = await listen(shareContexts(upstream, browser),
      {host, port, wsPath, pipe:host === undefined && port === undefined});
    if (host === undefined && port === undefined && process.platform !== 'win32')
      binding.dashboard = await serveDashboard(browser, binding.server.endpoint);
    const directory = registryDirectory();
    await mkdir(directory, {recursive:true, mode:0o700});
    const guid = 'browser-' + randomUUID();
    binding.file = join(directory, guid);
    const engine = browser.browserType().name();
    // The endpoint is a credential. Only the owner can read the descriptor.
    await writeFile(binding.file, JSON.stringify({
      title, workspaceDir, metadata, endpoint:binding.server.endpoint,
      playwrightVersion:version, playwrightLib:fileURLToPath(new URL('./index.js', import.meta.url)),
      browser:{guid, browserName:engine, launchOptions:{}},
    }), {mode:0o600, flag:'wx'});
    owners.set(binding.server.endpoint, new WeakRef(browser));
    return {endpoint:binding.server.endpoint};
  })();
  const disconnected = () => { unbind(browser).catch(() => {}); };
  binding.off = () => browser.off('disconnected', disconnected);
  browser.on('disconnected', disconnected);
  try { return await binding.ready; }
  catch (error) {
    await unbind(browser).catch(() => {});
    throw error;
  }
}

export async function unbind(browser) {
  const binding = bindings.get(browser);
  if (!binding) return;
  return binding.closing ??= (async () => {
    await binding.ready.catch(() => {});
    binding.off();
    if (binding.file) await rm(binding.file, {force:true});
    binding.dashboard?.close();
    owners.delete(binding.server?.endpoint);
    await binding.server?.close();
    bindings.delete(browser);
  })();
}

// --------------------------------------------------------- launchServer()

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const activeServers = new Set();
// A private reuse request after reconnect may expect an initial blank page.
// A disconnect destroys Chromium's client-owned contexts. Keep only a digest
// and a page-presence bit for a sequential reconnect to this local server.
const reuseSlots = new Map();
const installedHandlers = new Set();
let sigintHandlerCalled = false;

function killBrowserProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    if (process.platform === 'win32') process.kill(pid, 'SIGKILL');
    else process.kill(-pid, 'SIGKILL');
  } catch {}
}

function readUserDataDir(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const arg = raw.split('\0').find(part => part.startsWith('--user-data-dir='));
      return arg ? arg.slice('--user-data-dir='.length) : undefined;
    }
    if (process.platform !== 'win32') {
      const cmd = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
      const match = cmd.match(/(?:^|\s)--user-data-dir=(.*?)(?=\s+--|$)/);
      return match?.[1] || undefined;
    }
  } catch {}
  return undefined;
}

function removeDirSync(dir) {
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
}

function exitWithCode130() {
  if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
    // Allow stdout pipes to flush close events before exiting.
    setTimeout(() => process.exit(130), 100);
  } else {
    process.exit(130);
  }
}

async function gracefullyCloseAll() {
  await Promise.all([...activeServers].map(entry => entry.gracefullyClose().catch(() => {})));
}

function exitHandler() {
  for (const entry of [...activeServers]) entry.kill();
}

function sigintHandler() {
  if (sigintHandlerCalled) {
    process.off('SIGINT', sigintHandler);
    installedHandlers.delete('SIGINT');
    for (const entry of [...activeServers]) entry.kill();
    exitWithCode130();
  } else {
    sigintHandlerCalled = true;
    gracefullyCloseAll().then(() => exitWithCode130());
  }
}

function sigtermHandler() {
  void gracefullyCloseAll();
}

function sighupHandler() {
  void gracefullyCloseAll();
}

const processHandlers = {
  exit: exitHandler,
  SIGINT: sigintHandler,
  SIGTERM: sigtermHandler,
  SIGHUP: sighupHandler,
};

function syncProcessHandlers() {
  const needed = new Set();
  if (activeServers.size) {
    needed.add('exit');
    for (const entry of activeServers) {
      for (const signal of SIGNALS) {
        if (entry.signals[signal]) needed.add(signal);
      }
    }
  }
  for (const name of needed) {
    if (!installedHandlers.has(name)) {
      installedHandlers.add(name);
      process.on(name, processHandlers[name]);
    }
  }
  for (const name of [...installedHandlers]) {
    if (!needed.has(name)) {
      installedHandlers.delete(name);
      process.off(name, processHandlers[name]);
    }
  }
  if (!activeServers.size) sigintHandlerCalled = false;
}

export function registerServerLifecycle({ gracefullyClose, kill, signals = {} }) {
  const entry = {
    gracefullyClose,
    kill,
    signals: {
      SIGINT: signals.SIGINT !== false,
      SIGTERM: signals.SIGTERM !== false,
      SIGHUP: signals.SIGHUP !== false,
    },
  };
  activeServers.add(entry);
  syncProcessHandlers();
  return () => {
    if (activeServers.delete(entry)) syncProcessHandlers();
  };
}

function processHandle(pid) {
  const handle = new EventEmitter();
  Object.assign(handle, {pid, exitCode:null, signalCode:null});
  handle.kill = (signal = 'SIGTERM') => {
    if (handle.exitCode !== null || handle.signalCode !== null) return false;
    try { process.kill(pid, signal); return true; } catch { return false; }
  };
  return handle;
}

class BrowserServer extends EventEmitter {
  #browser;
  #server;
  #process;
  #closed;
  #resolveClosed;
  #unregister;
  #tempDir;
  #closeHook;
  #closeHookTimeout;
  #closeHookTimer;
  #closeHookPromise;
  #killed = false;
  #closing = false;
  #gracefullyClosing = false;
  #finished = false;

  // Drop the clients without ending the browser.
  _disconnectForTest() { return this.#server.close(); }

  constructor(browser, server, pid, {
    handleSIGINT = true,
    handleSIGTERM = true,
    handleSIGHUP = true,
    tempDir,
    closeHook,
    closeHookTimeout = 30000,
  } = {}) {
    super();
    this.#browser = browser;
    this.#server = server;
    reuseSlots.set(server.endpoint, {});
    this.#tempDir = tempDir;
    this._userDataDirForTest = tempDir;
    this.#closeHook = closeHook;
    this.#closeHookTimeout = closeHookTimeout;
    this.#process = processHandle(pid);
    this.#closed = new Promise(resolve => { this.#resolveClosed = resolve; });
    this.#unregister = registerServerLifecycle({
      signals: { SIGINT: handleSIGINT, SIGTERM: handleSIGTERM, SIGHUP: handleSIGHUP },
      gracefullyClose: () => this.#gracefullyClose(),
      kill: () => this.#forceKill(),
    });
    browser.on('disconnected', async () => {
      await server.close().catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 50));
      let signalCode = this.#killed ? 'SIGKILL' : null;
      let exitCode = !this.#killed && this.#closing ? 0 : null;
      const sigNum = browser._driver?._browserSignal;
      if (!signalCode && Number.isInteger(sigNum)) {
        signalCode = Object.entries(osConstants.signals).find(([, n]) => n === sigNum)?.[0] ?? null;
        exitCode = null;
      } else if (exitCode === null && !signalCode && Number.isInteger(browser._driver?._browserExitCode)) {
        exitCode = browser._driver._browserExitCode;
      }
      this.#finish(exitCode, signalCode);
    });
  }

  #finish(exitCode, signalCode) {
    if (this.#finished) return;
    this.#finished = true;
    reuseSlots.delete(this.#server.endpoint);
    clearTimeout(this.#closeHookTimer);
    this.#closeHookTimer = undefined;
    this.#unregister();
    const child = this.#process;
    child.exitCode = exitCode;
    child.signalCode = signalCode;
    child.emit('exit', exitCode, signalCode);
    child.emit('close', exitCode, signalCode);
    this.emit('close', exitCode, signalCode);
    this.#resolveClosed();
  }

  #forceKill() {
    this.#killed = true;
    clearTimeout(this.#closeHookTimer);
    this.#closeHookTimer = undefined;
    this.#unregister();
    if (!this.#finished) {
      killBrowserProcess(this.#process.pid);
      removeDirSync(this.#tempDir);
      this.#browser._driver?.abort(Error('Browser forcefully killed'));
      void this.#server.close().catch(() => {});
      this.#finish(null, 'SIGKILL');
    }
  }

  async #runCloseHook() {
    if (!this.#closeHook) return false;
    this.#closeHookPromise ??= new Promise(resolve => {
      this.#closeHookTimer = setTimeout(() => resolve(true), this.#closeHookTimeout);
      this.#closeHookTimer.unref?.();
      Promise.resolve().then(() => this.#closeHook()).then(
        () => resolve(false),
        () => resolve(true),
      );
    }).finally(() => {
      clearTimeout(this.#closeHookTimer);
      this.#closeHookTimer = undefined;
    });
    return this.#closeHookPromise;
  }

  async #gracefullyClose() {
    if (this.#gracefullyClosing) {
      this.#forceKill();
      await this.#closed;
      return;
    }
    this.#gracefullyClosing = true;
    await this.close();
  }

  wsEndpoint() { return this.#server.endpoint; }
  // The browser is a child of the Blood driver. This handle has its pid, can
  // signal it, and reports the end of the server. It has no stdio streams.
  process() { return this.#process; }

  async close() {
    if (this.#finished) return;
    this.#closing = true;
    const abort = await this.#runCloseHook();
    if (this.#killed || this.#finished) {
      await this.#closed;
      return;
    }
    await this.#server.close();
    const closePromise = abort && this.#browser._driver
      ? this.#browser._driver.close({ abort: true })
      : this.#browser.close();
    await closePromise.catch(error => { if (!this.#killed) throw error; });
    await this.#closed;
  }

  async kill() {
    if (!this.#finished) {
      this.#killed = true;
      clearTimeout(this.#closeHookTimer);
      this.#closeHookTimer = undefined;
      this.#unregister();
      await this.#server.close();
      killBrowserProcess(this.#process.pid);
      removeDirSync(this.#tempDir);
      if (this.#browser._driver) this.#browser._driver.abort(Error('Browser forcefully killed'));
      else await this.#browser.close().catch(() => {});
      this.#finish(null, 'SIGKILL');
    }
    await this.#closed;
  }

  [Symbol.asyncDispose]() { return this.close(); }
  [Symbol.dispose]() { void this.close().catch(() => {}); }
}

// Upstream's version check is tested by changing what the server reports.
export const serverVersion = () =>
  process.env.BLOOD_UPSTREAM_REFERENCE === '1' && process.env.PW_VERSION_OVERRIDE || PLAYWRIGHT_VERSION;

export async function launchServer(type, options = {}) {
  if (type.name() !== 'chromium') throw Error('launchServer is only supported in Chromium');
  if (options.channel !== undefined && typeof options.channel !== 'string')
    throw TypeError('channel: expected string, got ' + typeof options.channel);
  checkServerOptions(options);
  const {
    host, port, wsPath, allowedHosts, timeout:limit, args = [],
    handleSIGINT = true, handleSIGTERM = true, handleSIGHUP = true,
    __testHookGracefullyClose, __testHookBrowserCloseTimeout,
    // Playwright's names for one browser with a common set of contexts, and
    // for such a server with a persistent profile.
    _sharedBrowser:shared = false, _userDataDir:profile,
    ...launch
  } = options;
  const reference = process.env.BLOOD_UPSTREAM_REFERENCE === '1';
  const closeHook = reference && typeof __testHookGracefullyClose === 'function' ? __testHookGracefullyClose : undefined;
  const closeHookTimeout = reference && typeof __testHookBrowserCloseTimeout === 'number' ? __testHookBrowserCloseTimeout : 30000;
  const timeout = checkTimeout(limit);
  if (!Array.isArray(args)) throw TypeError('args must be an array of strings');
  const debugging = args.some(arg => typeof arg === 'string' && arg.startsWith('--remote-debugging-port='));
  let expired = false, timer;
  const start = (async () => {
    const settings = {...launch, ...(limit !== undefined ? {timeout:limit} : {}), args:debugging ? args : [...args, '--remote-debugging-port=0']};
    const persistent = profile === undefined ? undefined : await type.launchPersistentContext(profile, settings);
    const browser = persistent ? persistent.browser() : await type.launch(settings);
    try {
      const session = await browser.newBrowserCDPSession();
      if (options.logger?.isEnabled?.('protocol', 'verbose'))
        options.logger.log('protocol', 'verbose', 'SEND ► {"method":"SystemInfo.getProcessInfo"}', [], {});
      const {processInfo} = await session.send('SystemInfo.getProcessInfo');
      if (options.logger?.isEnabled?.('protocol', 'verbose'))
        options.logger.log('protocol', 'verbose', '◀ RECV {"result":{"processInfo":[]}}', [], {});
      await session.detach();
      const pid = processInfo.find(item => item.type === 'browser').id;
      const tempDir = readUserDataDir(pid);
      const info = {artifactsDir:launch.artifactsDir && resolve(launch.artifactsDir)};
      let open = socketUpstream(browser._cdp);
      if (shared) {
        const relay = new SharedBrowser(open, info);
        if (persistent) relay.addContext(persistent._id, sharedOptions(launch));
        open = relay.open;
      } else open = describeServer(open, info);
      const server = await listen(open, {host, port, wsPath, allowedHosts, version:serverVersion()});
      if (expired) await server.close();
      const result = new BrowserServer(browser, server, pid, {
        handleSIGINT, handleSIGTERM, handleSIGHUP, tempDir, closeHook, closeHookTimeout,
      });
      if (expired) await result.close();
      return result;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  })();
  if (!timeout) return start;
  try {
    return await Promise.race([start, new Promise((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new TimeoutError('launchServer: Timeout ' + timeout + 'ms exceeded.'));
      }, timeout);
    })]);
  } finally { clearTimeout(timer); }
}

// -------------------------------------------------------------- connect()

const PROTOCOLS = ['ws:', 'wss:'];

// Returns the endpoint and, for a name other than localhost, the loopback
// address it stands for. The connection goes to that address only.
async function checkServerEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint) throw TypeError('connect requires a WebSocket endpoint');
  if (isAbsolute(endpoint) || endpoint.startsWith('\\\\.\\pipe\\')) return {target:endpoint};
  try { return {target:checkEndpoint(endpoint, PROTOCOLS).href}; }
  catch (error) {
    const url = URL.parse(endpoint);
    if (url && PROTOCOLS.includes(url.protocol) && url.port && !url.username && !url.password && !isLoopback(url.hostname)) {
      try {
        const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), {all:true});
        if (addresses.length && addresses.every(({address, family}) => isLoopback(family === 6 ? '[' + address + ']' : address)))
          return {target:url.href, address:addresses[0].address};
      } catch (cause) {
        // Query strings can hold credentials.
        throw Error('connect only supports a loopback endpoint.\n<ws connecting> ' + url.origin + url.pathname + '\n<ws error> ' + cause.message, {cause});
      }
    }
    throw Error('connect only supports a ws:// or wss:// loopback endpoint with an explicit port, or a local pipe: ' +
      error.message.replace('CDP ', '').replace('connectOverCDP', 'connect'), {cause:error});
  }
}

export async function connect(Browser, type, endpoint, options = {}) {
  if (typeof endpoint === 'object' && endpoint) {
    options = endpoint;
    endpoint = options.wsEndpoint;
  }
  const engine = type.name();
  if (engine !== 'chromium') throw Error('connect is only supported in Chromium');
  const {target, address} = await checkServerEndpoint(endpoint);
  const {exposeNetwork} = options;
  const matches = exposeNetwork === undefined ? undefined : hostMatcher(exposeNetwork);
  const timeout = checkTimeout(options.timeout ?? 30000);
  const reference = process.env.BLOOD_UPSTREAM_REFERENCE === '1';
  if (reference && options.__testHookBeforeCreateBrowser) await options.__testHookBeforeCreateBrowser();
  const redirectPort = reference ? options.__testHookRedirectPortForwarding : undefined;
  const headers = {'User-Agent':defaultUserAgent(), 'x-playwright-browser':engine};
  if (matches) headers['x-playwright-proxy'] = exposeNetwork;
  // The server decides on everything else, and may refuse this as well.
  if (options.launchOptions?.headless === false) headers['x-playwright-launch-options'] = JSON.stringify({headless:false});
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (typeof value !== 'string') throw TypeError('Expected a string value for header ' + name);
    for (const existing of Object.keys(headers)) if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
    headers[name] = value;
  }
  const browser = new Browser(type, {
    driverPath:options.driverPath, artifactsDir:options.artifactsDir, logger:options.logger,
    slowMo:options.slowMo, engine,
    setup:{endpoint:target, address, headers, timeout, node:process.execPath, transport:fileURLToPath(new URL('./browser-transport.js', import.meta.url)),
      ...(matches ? {exposeNetwork, redirectPort} : {})},
  });
  browser._connected = true;
  browser._remote = {};
  if (reference) {
    browser._connection = {close:() => { void browser._driver.close().catch(() => {}); }};
    browser._parent = {...type, launch:async () => { throw Error('Launching more browsers is not allowed.'); }};
  }
  // A Unix socket cannot be relayed again by bind().
  if (/^wss?:/.test(target) && !address) browser._cdp = {endpoint:target, headers};
  await within(browser, timeout, 'connect', async () => {
    await browser._driver.ready();
    const handshake = await browser._driver.run(() => browser._driver.send('browser.connect'));
    if (handshake) {
      const {guid, logs, attachments} = JSON.parse(handshake);
      browser._guid = guid;
      browser._connectionLogs = logs;
      browser._connectionAttachments = attachments;
    }
    const session = await browser.newBrowserCDPSession();
    // Only a server of this client answers. A browser does not know the method.
    let shared = new SharedClient(browser, session);
    const [{product}, server] = await Promise.all([session.send('Browser.getVersion'), session.send('Blood.hello').catch(() => ({}))]);
    browser._version = product.split('/')[1];
    if (typeof server.artifactsDir === 'string') browser._remote.artifactsDir = server.artifactsDir;
    if (matches && !server.exposeNetwork) throw Error('exposeNetwork requires a server started with ./pw run-server');
    if (!server.shared) {
      shared = undefined;
      await session.detach();
      return;
    }
    browser._shared = shared;
    await shared.start(server.contexts, server.viewports);
  }, timeout);
  if (matches) {
    // API requests leave from this process, with the same view of the hosts.
    const proxy = await socksServer((host, port) => matches(host, port) ? dialExposed(host, port, redirectPort) : dial(host, port));
    browser._proxy = {server:proxy.server};
    browser.on('disconnected', () => { void proxy.close(); });
  }
  await watchBrowser(browser);
  const slot = reuseSlots.get(target);
  if (slot) {
    const generation = Symbol();
    const previous = slot.previous;
    slot.generation = generation;
    slot.previous = undefined;
    browser._localReuse = {
      previous,
      remember(hash, hasPage) {
        if (slot.generation === generation)
          slot.previous = {digest:createHash('sha256').update(hash).digest('hex'), hasPage};
      },
      take(hash) {
        const last = this.previous;
        this.previous = undefined;
        return slot.generation === generation && last?.hasPage &&
          last.digest === createHash('sha256').update(hash).digest('hex');
      },
    };
  }
  const binding = await boundDescriptor(target);
  if (binding) browser._attachShared = () => attachShared(browser);
  if (binding?.metadata?.dashboardApp) await browser._attachShared();
  return browser;
}

async function boundDescriptor(endpoint) {
  const directory = registryDirectory();
  for (const name of await readdir(directory).catch(() => [])) {
    try {
      const descriptor = JSON.parse(await readFile(join(directory, name), 'utf8'));
      if (descriptor.endpoint === endpoint) return descriptor;
    }
    catch {}
  }
  return false;
}

// Take over the owner's first context, without changing its settings.
async function attachShared(browser) {
  try {
    const context = await browser._attachContext({}, {noDefaults:true, maxPageAttachTime:5000});
    adoptPages(browser, context);
  } catch (error) {
    if (!/does not report its default context/.test(error.message)) throw error;
    throw Error('Error: unable to connect to a browser that does not have any contexts', {cause:error});
  }
}
