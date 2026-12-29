import { randomUUID } from 'node:crypto';
import { isURLPattern, matchesURL, compileURLGlob } from './network.js';

// Runs in each document. Only sockets which might match need the binding.
function install({name, revision, patterns}) {
  if (globalThis[name]) {
    globalThis[name].update(revision, patterns);
    return;
  }
  const Native = globalThis.WebSocket;
  const notify = globalThis.__blood_notify__;
  if (!Native || typeof notify !== 'function') return;
  const documentId = crypto.getRandomValues(new Uint32Array(4)).join('-');
  const sockets = new Map();
  const states = new WeakMap();
  let nextId = 0;
  let matchers;
  function update(version, rules) {
    if (version < revision) return;
    revision = version;
    matchers = rules.map(rule => rule && new RegExp(...rule));
  }
  update(revision, patterns);

  function path() {
    const result = [];
    for (let view = window; view !== view.top; view = view.parent) {
      const siblings = view.parent.frames;
      let index = 0;
      while (index < siblings.length && siblings[index] !== view) ++index;
      if (index === siblings.length) return;
      result.unshift(index);
    }
    return result;
  }
  function signal(state, event, ...args) {
    notify(JSON.stringify({name, id:state.id, path:state.path, args:[event, ...args]}));
  }
  function encode(bytes) {
    let data = '';
    for (let i = 0; i < bytes.length; i += 8192)
      data += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return btoa(data);
  }
  function decode(binary, data) {
    return binary ? Uint8Array.from(atob(data), char => char.charCodeAt(0)).buffer : data;
  }
  function open(state) {
    if (state.readyState !== Native.CONNECTING) return;
    state.readyState = Native.OPEN;
    state.socket.dispatchEvent(new Event('open'));
    for (const data of state.toPage.splice(0)) deliver(state, data);
  }
  function deliver(state, data) {
    // A mock can send a greeting and wait for a reply inside its route handler.
    // A connected socket still waits for the real browser handshake.
    if (!state.peer) open(state);
    if (state.readyState === Native.CONNECTING) state.toPage.push(data);
    if (state.readyState !== Native.OPEN) return;
    if (typeof data !== 'string' && state.binaryType === 'blob') data = new Blob([data]);
    state.socket.dispatchEvent(new MessageEvent('message', {data, origin:state.url.origin}));
  }
  function cleanup(state) {
    if (state.readyState === Native.CLOSED && (!state.peer || state.peer.readyState === Native.CLOSED))
      sockets.delete(state.id);
  }
  function closePage(state, code, reason, wasClean) {
    if (state.readyState === Native.CLOSED) return;
    state.readyState = Native.CLOSED;
    state.toPage.length = 0;
    state.socket.dispatchEvent(new CloseEvent('close', {code:code ?? 1005, reason, wasClean}));
    if (!state.pageCloseSent && !state.passthrough) signal(state, 'pageClose', code, reason, wasClean);
    cleanup(state);
  }
  function closeServer(state, code, reason, wasClean) {
    if (!state.peer) return closePage(state, code, reason, wasClean);
    if (state.peer.readyState >= Native.CLOSING) return;
    // The browser's DOM API only permits applications to send these codes.
    // Omitting the optional arguments matters: Chromium coerces an explicit
    // undefined followed by a reason to a forbidden close code of zero.
    if (code === 1000 || (code >= 3000 && code <= 4999)) state.peer.close(code, reason);
    else if (reason) state.peer.close(1000, reason);
    else state.peer.close();
  }
  function sendServer(state, data) {
    if (!state.peer || state.peer.readyState === Native.CLOSED) return;
    if (state.peer.readyState === Native.CONNECTING) state.toServer.push(data);
    else state.peer.send(data);
  }
  function connect(state, passthrough) {
    state.passthrough = passthrough;
    const peer = state.peer = new Native(state.url.href, state.protocols);
    peer.binaryType = 'arraybuffer';
    peer.onopen = () => {
      for (const data of state.toServer.splice(0)) peer.send(data);
      open(state);
    };
    peer.onmessage = ({data}) => {
      if (passthrough) deliver(state, data);
      else if (typeof data === 'string') signal(state, 'serverMessage', false, data);
      else signal(state, 'serverMessage', true, encode(new Uint8Array(data)));
    };
    peer.onerror = () => state.socket.dispatchEvent(new Event('error'));
    peer.onclose = ({code, reason, wasClean}) => {
      state.toServer.length = 0;
      if (passthrough) closePage(state, code, reason, wasClean);
      else signal(state, 'serverClose', code, reason, wasClean);
      cleanup(state);
    };
  }

  class RoutedSocket extends EventTarget {
    get url() { return states.get(this).url.href; }
    get readyState() { return states.get(this).readyState; }
    get bufferedAmount() { return states.get(this).peer?.bufferedAmount ?? 0; }
    get protocol() {
      const state = states.get(this);
      return state.peer?.protocol ?? (state.readyState === Native.OPEN ? state.protocols[0] ?? '' : '');
    }
    get extensions() { return states.get(this).peer?.extensions ?? ''; }
    get binaryType() { return states.get(this).binaryType; }
    set binaryType(type) {
      if (type === 'blob' || type === 'arraybuffer') states.get(this).binaryType = type;
    }
    send(data) {
      const state = states.get(this);
      if (state.readyState === Native.CONNECTING) throw new DOMException('WebSocket is still connecting', 'InvalidStateError');
      if (state.readyState !== Native.OPEN) return;
      if (state.passthrough) return sendServer(state, data);
      const binary = data instanceof Blob || ArrayBuffer.isView(data) || data instanceof ArrayBuffer;
      // Snapshot mutable views before yielding to a prior Blob conversion.
      if (ArrayBuffer.isView(data)) data = new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      else if (data instanceof ArrayBuffer) data = new Uint8Array(data.slice(0));
      else if (!binary) data = String(data).toWellFormed();
      state.outgoing = state.outgoing.then(async () => {
        if (data instanceof Blob) data = new Uint8Array(await data.arrayBuffer());
        signal(state, 'pageMessage', binary, binary ? encode(data) : data);
      }).catch(() => {});
    }
    close(code, reason = '') {
      if (code !== undefined) {
        code = Number(code) & 65535;
        if (code !== 1000 && !(code >= 3000 && code <= 4999))
          throw new DOMException('Invalid WebSocket close code', 'InvalidAccessError');
      }
      reason = String(reason).toWellFormed();
      if (new TextEncoder().encode(reason).length > 123)
        throw new DOMException('WebSocket close reason exceeds 123 bytes', 'SyntaxError');
      const state = states.get(this);
      if (state.readyState >= Native.CLOSING) return;
      state.readyState = Native.CLOSING;
      if (state.passthrough) return closeServer(state, code, reason, true);
      state.pageCloseSent = true;
      state.outgoing.then(() => signal(state, 'pageClose', code, reason, true));
    }
  }
  Object.setPrototypeOf(RoutedSocket.prototype, Native.prototype);
  for (const type of ['open', 'message', 'error', 'close']) {
    Object.defineProperty(RoutedSocket.prototype, 'on' + type, {
      configurable:true, enumerable:true,
      get() { return states.get(this).listeners[type] ?? null; },
      set(listener) {
        const listeners = states.get(this).listeners;
        const before = listeners[type];
        if (before) this.removeEventListener(type, before);
        listeners[type] = typeof listener === 'function' ? listener : null;
        if (listeners[type]) this.addEventListener(type, listeners[type]);
      },
    });
  }
  globalThis.WebSocket = new Proxy(Native, {
    construct(target, args, newTarget) {
      if (!args.length) return Reflect.construct(target, args, newTarget);
      // The native constructor would coerce the URL once.
      args[0] = `${args[0]}`;
      let url;
      try { url = new URL(args[0], document.baseURI); }
      catch { return Reflect.construct(target, args, newTarget); }
      if (url.protocol === 'http:' || url.protocol === 'https:') url.protocol = url.protocol.replace('http', 'ws');
      if (!['ws:', 'wss:'].includes(url.protocol) || url.href.includes('#') ||
          !matchers.some(rule => {
            if (!rule) return true;
            rule.lastIndex = 0;
            return rule.test(url.href);
          }))
        return Reflect.construct(target, args, newTarget);
      const framePath = path();
      if (!framePath) return Reflect.construct(target, args, newTarget);
      const input = args[1];
      const protocols = input === undefined ? [] : typeof input?.[Symbol.iterator] === 'function' && typeof input !== 'string'
        ? Array.from(input, String) : [String(input)];
      const validProtocol = /^[!#$%&'*+.^_`|~\w-]+$/;
      if (protocols.some(protocol => !validProtocol.test(protocol)) || new Set(protocols).size !== protocols.length)
        throw new DOMException('Invalid WebSocket subprotocol', 'SyntaxError');
      const socket = new RoutedSocket();
      const id = documentId + ':' + ++nextId;
      const state = {id, socket, url, protocols, path:framePath, listeners:{},
        readyState:Native.CONNECTING, binaryType:'blob', toPage:[], toServer:[], outgoing:Promise.resolve()};
      states.set(socket, state);
      sockets.set(id, state);
      signal(state, 'create', url.href, protocols);
      return socket;
    },
  });
  Object.defineProperty(globalThis, name, {value:{
    update,
    dispatch(id, action, args) {
      const state = sockets.get(id);
      if (!state) return;
      if (action === 'connect' || action === 'passthrough') connect(state, action === 'passthrough');
      else if (action === 'open') open(state);
      else if (action === 'sendPage') deliver(state, decode(...args));
      else if (action === 'sendServer') sendServer(state, decode(...args));
      else if (action === 'closePage') closePage(state, ...args);
      else if (action === 'closeServer') closeServer(state, ...args);
    },
  }});
  window.addEventListener('pagehide', () => {
    for (const state of sockets.values()) {
      if (!state.passthrough) signal(state, 'gone');
      state.peer?.close();
    }
    sockets.clear();
  });
}

export function installWebSocketRoutes(owner) {
  const page = owner._context ? owner : undefined;
  const context = owner._context ?? owner;
  const rules = owner._webSocketRules = [];
  owner.routeWebSocket = async (pattern, handler) => {
    if (owner.isClosed() || owner._closing) throw Error('Target page, context or browser has been closed');
    if (typeof handler !== 'function' || !(typeof pattern === 'string' || typeof pattern === 'function' ||
        pattern instanceof RegExp || isURLPattern(pattern))) throw TypeError('Expected a URL pattern and a WebSocket route callback');
    if (typeof pattern === 'string' && pattern && !pattern.startsWith('*')) {
      const base = context._baseURL;
      if (base || /^[a-z]+:\/\//i.test(pattern)) pattern = new URL(pattern, base).href;
      pattern = pattern.replace(/^http(s?):/, 'ws$1:');
    }
    const filter = typeof pattern === 'string' ? compileURLGlob((pattern || '**').replaceAll('\\?', '?')) : pattern;
    const rule = {pattern, handler, filter:filter instanceof RegExp ? [filter.source, filter.flags] : null};
    const shared = context._browser?._shared;
    const register = async () => {
      const acquired = [];
      try {
        if (shared) {
          for (const target of page ? [page] : [...owner.pages(), context]) {
            if (await shared.acquire('webSocketRoutes', target, 'Another client is already routing WebSockets'))
              acquired.push(target);
          }
        }
        rules.unshift(rule);
        await Promise.all((page ? [page] : owner.pages()).map(page => page._setupWebSocketRoutes()));
      } catch (error) {
        const index = rules.indexOf(rule);
        if (index !== -1) {
          rules.splice(index, 1);
          await Promise.allSettled((page ? [page] : owner.pages()).map(page => page._setupWebSocketRoutes()));
        }
        await Promise.allSettled(acquired.map(target => shared.release('webSocketRoutes', target)));
        throw error;
      }
    };
    if (!shared) return register();
    // A concurrent registration must not borrow a lock that may roll back.
    const pending = (context._webSocketRegistration ?? Promise.resolve()).then(register);
    context._webSocketRegistration = pending.catch(() => {});
    return pending;
  };
  if (!page) return;

  let name;
  const sockets = new Map();
  let enabled = false, script, setup = Promise.resolve(), revision = 0;
  const currentRules = () => [...rules, ...context._webSocketRules];
  const report = error => { if (!page.isClosed() && !page._closing) page._eventFailure = error; };
  function forget(socket) {
    if (!sockets.delete(socket.id)) return;
    socket.gone = true;
    for (const side of [socket.page, socket.server]) {
      if (!side.closed) run(side.onClose, undefined, undefined);
      side.closed = true;
    }
  }
  function run(handler, ...args) {
    if (handler) Promise.resolve().then(() => handler(...args)).catch(report);
  }
  function terminate(frame) {
    for (const socket of sockets.values())
      if (!frame || frame === socket.frame) forget(socket);
  }
  function startListening() {
    page.on('close', () => terminate());
    page.on('framedetached', terminate);
    let generation = page._generation;
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame() || generation === page._generation) return;
      generation = page._generation;
      for (const socket of sockets.values())
        if (socket.generation !== generation) forget(socket);
    });
  }
  page._setupWebSocketRoutes = () => {
    if (!currentRules().length && !enabled) return;
    const result = setup.then(async () => {
      if (page.isClosed() || page._closing) return;
      if (!enabled) {
        name ??= '__blood_websocket_' + randomUUID().replaceAll('-', '');
        await page._addBindingNotification(name, receive);
        enabled = true;
        startListening();
      }
      const config = {name, revision:++revision, patterns:currentRules().map(rule => rule.filter)};
      const source = '(' + install + ')(' + JSON.stringify(config) + ')';
      const previous = script;
      script = await page.addInitScript(source);
      await previous?.dispose();
      await page._refreshDocument();
      await Promise.all(page.frames().map(frame => frame.evaluate(source).catch(error => {
        if (!frame.isDetached() && !page.isClosed() && !page._closing &&
            !/Execution context was destroyed/.test(error.message)) throw error;
      })));
    });
    setup = result.catch(() => {});
    return result;
  };

  function frameAt(path) {
    return path.reduce((parent, index) => parent?.childFrames().find(frame => frame._path.at(-1) === index), page.mainFrame());
  }
  async function create(id, path, url, protocols) {
    if (sockets.has(id) || page._closing) return;
    let frame = frameAt(path);
    if (!frame) {
      await page._refreshDocument();
      frame = frameAt(path);
    }
    if (!frame || frame.isDetached() || page._closing) return;
    const socket = {id, frame, generation:page._generation, page:{}, server:{}};
    sockets.set(id, socket);
    let tail = Promise.resolve();
    function command(action, ...args) {
      tail = tail.then(async () => {
        if (socket.gone || page.isClosed() || page._closing || frame.isDetached()) return;
        await frame.evaluate(({name, id, action, args}) => globalThis[name]?.dispatch(id, action, args),
          {name, id, action, args});
      }).catch(error => {
        if (!socket.gone && !frame.isDetached() && !/Execution context was destroyed/.test(error.message)) report(error);
      });
      return tail;
    }
    function route(side, target) {
      return {
        url: () => url,
        protocols: () => [...protocols],
        onMessage(handler) { side.onMessage = handler; },
        onClose(handler) { side.onClose = handler; },
        send(message) {
          if (typeof message === 'string') void command('send' + target, false, message);
          else if (Buffer.isBuffer(message)) void command('send' + target, true, message.toString('base64'));
          else throw TypeError('Expected a string or Buffer');
        },
        close({code, reason} = {}) { return command('close' + target, code, reason, true); },
        connectToServer() {
          if (target === 'Server') throw Error('connectToServer must be called on the page-side WebSocketRoute');
          if (socket.connected) throw Error('Already connected to the server');
          socket.connected = true;
          void command('connect');
          return serverRoute;
        },
        [Symbol.asyncDispose]() { return this.close(); },
      };
    }
    const pageRoute = route(socket.page, 'Page');
    const serverRoute = route(socket.server, 'Server');
    socket.event = (event, ...args) => {
      const fromPage = event.startsWith('page');
      const side = fromPage ? socket.page : socket.server;
      const target = fromPage ? 'Server' : 'Page';
      if (event.endsWith('Message')) {
        const [binary, data] = args;
        if (side.onMessage) run(side.onMessage, binary ? Buffer.from(data, 'base64') : data);
        else if (!fromPage || socket.connected) void command('send' + target, binary, data);
      } else if (!side.closed) {
        side.closed = true;
        if (side.onClose) run(side.onClose, args[0] ?? undefined, args[1] ?? undefined);
        else void command('close' + target, ...args);
        if (socket.page.closed && (socket.server.closed || !socket.connected))
          sockets.delete(id);
      }
    };
    try {
      const rule = currentRules().find(rule => matchesURL(rule.pattern, url));
      if (!rule) {
        await command('passthrough');
        sockets.delete(id);
        return;
      }
      await rule.handler(pageRoute);
      if (!socket.connected) await command('open');
    } catch (error) {
      await command('closePage', 1011, '', false);
      report(error);
    }
  }
  function receive({id, path, args:[event, ...args]}) {
    if (event === 'create' && typeof args[0] === 'string' && Array.isArray(args[1]) &&
        args[1].every(protocol => typeof protocol === 'string')) create(id, path, ...args).catch(report);
    else if (event === 'gone') {
      const socket = sockets.get(id);
      if (socket) forget(socket);
    } else if (event === 'pageClose' || event === 'serverClose') {
      const [code, reason, wasClean] = args;
      sockets.get(id)?.event(event, code ?? undefined, reason ?? undefined, wasClean);
    } else if ((event === 'pageMessage' || event === 'serverMessage') &&
               typeof args[0] === 'boolean' && typeof args[1] === 'string') {
      sockets.get(id)?.event(event, ...args);
    }
  }
}
