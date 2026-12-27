// BrowserServer, browserType.connect() and browser.bind().
//
// The server relays one WebSocket per client to its own connection to
// Chromium: a socket on the debugging port, or, for a browser which only has
// the private pipe, a browser session multiplexed through the Blood driver.
// A client is an ordinary CDP client of the Blood driver, so it has its own
// contexts, which Chromium disposes when it leaves.
//
// Run as a script, this file is the driver's transport helper for connect().
// It is like cdp-transport.mjs, but it reports a refused handshake and can
// reach a Unix socket.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { constants as osConstants, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEndpoint, isLoopback } from './cdp-endpoint.js';
import { adoptPages, checkTimeout, within, watchBrowser } from './attachment.js';
import { registryDirectory, version } from './cli/registry.js';
import { TimeoutError } from './errors.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 256 * 1024 * 1024;
const acceptKey = key => createHash('sha1').update(key + GUID).digest('base64');

// ---------------------------------------------------------------- RFC 6455

function frame(opcode, payload, masked) {
  const length = payload.length;
  const extra = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const header = Buffer.alloc(2 + extra + (masked ? 4 : 0));
  header[0] = 0x80 | opcode;
  header[1] = (masked ? 0x80 : 0) | (extra === 0 ? length : extra === 2 ? 126 : 127);
  if (extra === 2) header.writeUInt16BE(length, 2);
  if (extra === 8) header.writeBigUInt64BE(BigInt(length), 2);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = randomBytes(4);
  mask.copy(header, 2 + extra);
  const data = Buffer.from(payload);
  for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
  return Buffer.concat([header, data]);
}

// One side of an established WebSocket. Emits 'message' (string) and, once,
// 'close' (code, reason). A protocol violation closes the connection.
export class WebSocketPeer extends EventEmitter {
  #chunks = [];
  #length = 0;
  #needed = 2;
  #fragments = [];
  #fragmentLength = 0;
  #closeSent = false;
  #closed = false;
  #close = [1006, ''];

  constructor(socket, {client = false, head} = {}) {
    super();
    this.socket = socket;
    this.client = client;
    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);
    socket.on('data', chunk => this.#data(chunk));
    socket.on('error', () => {});
    socket.on('end', () => socket.end());
    socket.on('close', () => {
      this.#closed = true;
      this.emit('close', ...this.#close);
    });
    if (head?.length) queueMicrotask(() => this.#data(head));
  }

  send(text) {
    if (!this.#closed && !this.#closeSent) this.socket.write(frame(1, Buffer.from(text), this.client));
  }

  close(code = 1000, reason = '') {
    if (this.#closed || this.#closeSent) return;
    this.#closeSent = true;
    if (this.#close[0] === 1006) this.#close = [code, reason];
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2);
    this.socket.end(frame(8, payload.subarray(0, 125), this.client));
    // Do not wait forever for a peer which never finishes the handshake.
    setTimeout(() => this.socket.destroy(), 2000).unref();
  }

  #data(chunk) {
    if (this.#closeSent) return;
    this.#chunks.push(chunk);
    this.#length += chunk.length;
    // Join the chunks only once a whole header or frame has arrived.
    while (this.#length >= this.#needed && !this.#closeSent) {
      const buffer = this.#chunks.length === 1 ? this.#chunks[0] : Buffer.concat(this.#chunks);
      this.#chunks = [buffer];
      const fin = buffer[0] & 0x80, opcode = buffer[0] & 0x0f, masked = !!(buffer[1] & 0x80);
      if (buffer[0] & 0x70 || masked === this.client) return this.close(1002, 'Protocol error');
      let size = buffer[1] & 0x7f, offset = 2;
      const extra = size === 126 ? 2 : size === 127 ? 8 : 0;
      if (buffer.length < offset + extra) { this.#needed = offset + extra; return; }
      if (extra) size = extra === 2 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      offset += extra + (masked ? 4 : 0);
      if (size > MAX_MESSAGE - this.#fragmentLength) return this.close(1009, 'Message too large');
      if (opcode >= 8 && (size > 125 || !fin)) return this.close(1002, 'Protocol error');
      if (buffer.length < offset + size) { this.#needed = offset + size; return; }
      const payload = buffer.subarray(offset, offset + size);
      if (masked) {
        const mask = buffer.subarray(offset - 4, offset);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      this.#chunks = [buffer.subarray(offset + size)];
      this.#length = this.#chunks[0].length;
      this.#needed = 2;
      this.#frame(!!fin, opcode, payload);
    }
  }

  #frame(fin, opcode, payload) {
    if (opcode === 8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.#close = [code, payload.subarray(2).toString()];
      return this.close(code === 1005 ? 1000 : code);
    }
    if (opcode === 9) return void this.socket.write(frame(10, payload, this.client));
    if (opcode === 10) return;
    if (opcode > 2 || (opcode === 0) !== !!this.#fragments.length) return this.close(1002, 'Protocol error');
    this.#fragments.push(payload);
    this.#fragmentLength += payload.length;
    if (!fin) return;
    const message = Buffer.concat(this.#fragments).toString();
    this.#fragments = [];
    this.#fragmentLength = 0;
    this.emit('message', message);
  }
}

// ------------------------------------------------------------------ Server

const hostName = value => /^(\[[^\]]*\]|[^:]*)(:\d*)?$/.exec(value ?? '')?.[1]?.toLowerCase();

function refuse(socket, status, text) {
  socket.on('error', () => {});
  socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\nConnection: close\r\n\r\n${text}`);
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
async function listen(open, {host = '127.0.0.1', port = 0, wsPath, allowedHosts, pipe = false}) {
  const path = '/' + (wsPath === undefined ? randomBytes(16).toString('hex') : wsPath.replace(/^\/+/, ''));
  const loopback = isLoopback(host === '::1' ? '[::1]' : host);
  const allowed = allowedHosts?.map(item => item.toLowerCase());
  const peers = new Set();
  const server = http.createServer((request, response) => {
    response.writeHead(404).end();
  });

  server.on('upgrade', (request, socket, head) => {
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
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
    relay(new WebSocketPeer(socket, {head}), open, peers);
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
function socketUpstream({endpoint, headers}) {
  return (deliver, closed) => {
    let queue = [];
    const socket = new WebSocket(endpoint, {headers});
    socket.onopen = () => {
      for (const message of queue) socket.send(message);
      queue = undefined;
    };
    socket.onmessage = ({data}) => deliver(typeof data === 'string' ? data : Buffer.from(data).toString());
    socket.onerror = () => {};
    socket.onclose = closed;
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

function relay(peer, open, peers) {
  peers.add(peer);
  const upstream = open(message => peer.send(message), () => peer.close(1001, 'Browser closed'));
  peer.on('message', message => {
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

// ---------------------------------------------------------------- bind()

const bindings = new WeakMap();

export async function bind(browser, title, options = {}) {
  if (typeof title !== 'string') throw TypeError('title must be a string');
  checkServerOptions(options);
  if (bindings.has(browser)) throw Error('Browser is already bound');
  if (!browser.isConnected()) throw Error('Target page, context or browser has been closed');
  if (browser.browserType().name() !== 'chromium') throw Error('browser.bind is only supported in Chromium');
  const binding = {};
  bindings.set(browser, binding);
  binding.ready = (async () => {
    const {host, port, wsPath, workspaceDir, metadata} = options;
    const upstream = browser._cdp ? socketUpstream(browser._cdp) : pipeUpstream(browser._driver);
    binding.server = await listen(shareContexts(upstream, browser),
      {host, port, wsPath, pipe:host === undefined && port === undefined});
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
    await binding.server?.close();
    bindings.delete(browser);
  })();
}

// --------------------------------------------------------- launchServer()

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const activeServers = new Set();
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

export async function launchServer(type, options = {}) {
  if (type.name() !== 'chromium') throw Error('launchServer is only supported in Chromium');
  if (options.channel !== undefined && typeof options.channel !== 'string')
    throw TypeError('channel: expected string, got ' + typeof options.channel);
  checkServerOptions(options);
  const {
    host, port, wsPath, allowedHosts, timeout:limit, args = [],
    handleSIGINT = true, handleSIGTERM = true, handleSIGHUP = true,
    __testHookGracefullyClose, __testHookBrowserCloseTimeout,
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
    const browser = await type.launch({...launch, ...(limit !== undefined ? {timeout:limit} : {}), args:debugging ? args : [...args, '--remote-debugging-port=0']});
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
      const server = await listen(socketUpstream(browser._cdp), {host, port, wsPath, allowedHosts});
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

function checkServerEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || !endpoint) throw TypeError('connect requires a WebSocket endpoint');
  if (isAbsolute(endpoint) || endpoint.startsWith('\\\\.\\pipe\\')) return endpoint;
  try { return checkEndpoint(endpoint, ['ws:']).href; }
  catch (error) {
    throw Error('connect only supports a ws:// loopback endpoint with an explicit port, or a local pipe: ' +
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
  const target = checkServerEndpoint(endpoint);
  if (options.exposeNetwork !== undefined) throw Error('connect does not support exposeNetwork');
  const timeout = checkTimeout(options.timeout ?? 30000);
  const headers = {'User-Agent':'Playwright-Blood/' + version, 'x-playwright-browser':engine};
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (typeof value !== 'string') throw TypeError('Expected a string value for header ' + name);
    if (name.toLowerCase() === 'user-agent') delete headers['User-Agent'];
    headers[name] = value;
  }
  const browser = new Browser(type, {
    driverPath:options.driverPath, artifactsDir:options.artifactsDir, logger:options.logger,
    slowMo:options.slowMo, engine,
    setup:{endpoint:target, headers, timeout, node:process.execPath, transport:fileURLToPath(import.meta.url)},
  });
  browser._connected = true;
  // A Unix socket cannot be relayed again by bind().
  if (target.startsWith('ws:')) browser._cdp = {endpoint:target, headers};
  await within(browser, timeout && timeout + 5000, 'connect', async () => {
    await browser._driver.ready();
    await browser._driver.run(() => browser._driver.send('browser.connect'));
    const session = await browser.newBrowserCDPSession();
    browser._version = (await session.send('Browser.getVersion')).product.split('/')[1];
    await session.detach();
  }, timeout);
  await watchBrowser(browser);
  if (await isBound(target)) browser._attachShared = () => attachShared(browser);
  return browser;
}

async function isBound(endpoint) {
  const directory = registryDirectory();
  for (const name of await readdir(directory).catch(() => [])) {
    try { if (JSON.parse(await readFile(join(directory, name), 'utf8')).endpoint === endpoint) return true; }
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

// ------------------------------------------------------- Transport helper

// Copy messages between the Blood driver's NUL framed pipe and the server.
function transport() {
  const {endpoint, headers = {}, timeout = 30000} = JSON.parse(process.env.BLOOD_BROWSER_SETUP);
  const write = text => process.stdout.write(text + '\0');
  const report = (method, reason = '') => write(JSON.stringify({method:'Transport.' + method, params:{reason}}));
  let finished = false, peer, queue = [], input = [];
  function finish(reason) {
    if (finished) return;
    finished = true;
    if (reason !== undefined) report('closed', reason);
    process.stdout.end(() => process.exit(0));
  }
  process.stdout.on('error', () => process.exit(0));

  const pipe = !endpoint.startsWith('ws:');
  const url = pipe ? undefined : new URL(endpoint);
  // Query strings can hold credentials. Keep them out of errors and logs.
  const shown = pipe ? endpoint : url.origin + url.pathname;
  const fail = text => finish('<ws connecting> ' + shown + '\n<ws error> ' + text);
  const key = randomBytes(16).toString('base64');
  const request = http.request({
    ...(pipe ? {socketPath:endpoint, path:'/'} :
      {host:url.hostname.replace(/^\[|\]$/g, ''), port:url.port, path:url.pathname + url.search}),
    agent:false,
    headers:{...headers, Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Key':key, 'Sec-WebSocket-Version':'13'},
  });
  const timer = timeout && setTimeout(() => finish('Timeout ' + timeout + 'ms exceeded while connecting to ' + shown), timeout);
  request.on('error', error => fail(error.message || error.code));
  request.on('response', response => {
    let body = '';
    response.setEncoding('utf8');
    const done = () => fail(response.statusCode + ' ' + response.statusMessage + '\n' + body);
    response.on('data', chunk => { if ((body += chunk).length > 65536) done(); });
    response.on('end', done);
  });
  request.on('upgrade', (response, socket, head) => {
    clearTimeout(timer);
    if (response.headers['sec-websocket-accept'] !== acceptKey(key)) return fail('Invalid Sec-WebSocket-Accept');
    peer = new WebSocketPeer(socket, {client:true, head});
    peer.on('message', write);
    peer.on('close', (code, reason) => finish(reason || 'WebSocket closed with code ' + code));
    report('opened');
    for (const message of queue.splice(0)) peer.send(message);
  });
  request.end();

  process.stdin.on('data', chunk => {
    let start = 0;
    for (let end; (end = chunk.indexOf(0, start)) >= 0; start = end + 1) {
      input.push(chunk.subarray(start, end));
      const message = Buffer.concat(input).toString();
      input = [];
      if (peer) peer.send(message);
      else queue.push(message);
    }
    if (start < chunk.length) input.push(chunk.subarray(start));
  });
  process.stdin.on('end', () => {
    // The driver disconnects by closing its pipe. The browser keeps running.
    finished = true;
    if (!peer) return process.exit(0);
    peer.on('close', () => process.exit(0));
    peer.close();
    setTimeout(() => process.exit(0), 1000);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.env.BLOOD_BROWSER_SETUP) transport();
