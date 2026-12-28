import { EventEmitter } from 'node:events';
import { listen } from './browser-server.js';
import { isLoopback } from './cdp-endpoint.js';
import { TimeoutError } from './errors.js';

// A server coordinates exclusive use of a local emulator. The client must
// independently opt into that same emulator and resolve its own ADB transport.
// The WebSocket never accepts shell commands, filenames or arbitrary RPCs.
export async function serveAndroid(identity, {host = '127.0.0.1', port = 0, wsPath} = {}) {
  if (!['localhost', '127.0.0.1', '::1', '[::1]', '0.0.0.0'].includes(host))
    throw Error('Android server requires a local host');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw RangeError('Invalid Android server port');
  if (wsPath !== undefined && !/^\/?[A-Za-z0-9._~-]+$/.test(wsPath)) throw Error('Invalid Android server path');
  const waiting = new Set();
  let active, closing;
  function grant() {
    if (active || closing || !waiting.size) return;
    active = waiting.values().next().value;
    waiting.delete(active);
    active.deliver(JSON.stringify({type:'android', ...identity}));
  }
  const server = await listen((deliver, close) => {
    const client = {
      deliver,
      send() { close(1003, 'Unexpected Android message'); },
      close() {
        waiting.delete(client);
        if (active === client) active = undefined;
        grant();
      },
    };
    waiting.add(client);
    grant();
    return client;
  }, {host, port, wsPath, localClientsOnly:true});
  const result = new EventEmitter();
  result.wsEndpoint = () => server.endpoint;
  result.kill = result.close = result[Symbol.asyncDispose] = () => closing ??= server.close().then(() => {
    result.emit('close');
  });
  return result;
}

export async function connectAndroid(endpoint, timeout, acquire) {
  const url = new URL(endpoint);
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (!isLoopback(url.hostname) || url.protocol !== 'ws:' || !url.port || url.username || url.password || url.hash)
    throw Error('android.connect requires a local WebSocket endpoint');
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const ready = Promise.withResolvers();
  const closed = Promise.withResolvers();
  let received = false, device, timer, cancelled = false;
  function fail(error) {
    cancelled = true;
    ready.reject(error);
    socket.close();
  }
  if (timeout) timer = setTimeout(() => fail(new TimeoutError('android.connect: Timeout ' + timeout + 'ms exceeded')), timeout);
  socket.onerror = () => ready.reject(Error('android.connect: WebSocket connection failed'));
  socket.onclose = () => {
    closed.resolve();
    ready.reject(Error('android.connect: server closed'));
    if (device) void device.close().catch(() => {});
  };
  socket.onmessage = async ({data}) => {
    if (cancelled) return;
    if (received) return fail(Error('Unexpected Android server message'));
    received = true;
    try {
      const text = typeof data === 'string' ? data : Buffer.from(data).toString();
      if (text.length > 1024) throw Error('Invalid Android server message');
      const message = JSON.parse(text);
      if (message.type !== 'android' || typeof message.serial !== 'string' || typeof message.transport !== 'string')
        throw Error('Invalid Android server identity');
      device = await acquire(message);
      if (cancelled || socket.readyState !== WebSocket.OPEN) return await device.close();
      const close = device.close.bind(device);
      device.once('close', () => socket.close());
      device.close = async () => {
        try { await close(); }
        finally { socket.close(); await closed.promise; }
      };
      ready.resolve(device);
    } catch (error) { fail(error); }
  };
  try { return await ready.promise; }
  finally { clearTimeout(timer); }
}
