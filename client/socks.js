// exposeNetwork: the browser of a remote server reaches hosts through the
// client. The server runs a SOCKS5 proxy on loopback for one browser, and asks
// the client over their WebSocket to connect to the hosts it has exposed.
import { once } from 'node:events';
import { connect, createServer } from 'node:net';

const HIGH_WATER = 4 * 1024 * 1024;

// Comma separated hosts: "*", "<loopback>", "*.example.test", "host:8080".
export function hostMatcher(pattern) {
  if (typeof pattern !== 'string') throw TypeError('exposeNetwork: expected string, got ' + typeof pattern);
  const rules = pattern.split(',').map(item => item.trim().toLowerCase()).filter(Boolean).map(rule => {
    if (rule === '*') return () => true;
    if (rule === '<loopback>')
      return host => host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '::1';
    const [, name, port] = /^(\[[^\]]+\]|[^:]*|[^[]*:[^[]*:[^[]*)(?::(\d+))?$/.exec(rule) ?? [];
    if (!name) throw Error('exposeNetwork: unsupported pattern ' + rule);
    const wanted = name.replace(/^\[|\]$/g, '');
    return (host, actual) => (!port || Number(port) === actual) &&
      (wanted.startsWith('*.') ? host.endsWith(wanted.slice(1)) : host === wanted);
  });
  return (host, port) => rules.some(rule => rule(host.toLowerCase(), port));
}

export async function dial(host, port) {
  const socket = connect({host, port});
  socket.setNoDelay(true);
  await once(socket, 'connect');
  return socket;
}

// For an exposed host, local.playwright means the client's own machine.
export const dialExposed = (host, port, redirectPort) =>
  dial(host === 'local.playwright' ? 'localhost' : host, redirectPort ?? port);

const FAILURES = {ENOTFOUND:4, EAI_AGAIN:4, ETIMEDOUT:4, EHOSTUNREACH:4, ENETUNREACH:3, EACCES:2};
const reply = code => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

// Reads the greeting and one CONNECT request without authentication.
async function negotiate(socket) {
  let buffer = Buffer.alloc(0);
  const read = async length => {
    while (buffer.length < length) {
      const chunk = socket.read();
      if (chunk) { buffer = Buffer.concat([buffer, chunk]); continue; }
      if (socket.readableEnded || socket.destroyed) throw Error('SOCKS client has gone');
      await new Promise(resolve => {
        const done = () => { for (const name of ['readable', 'end', 'close']) socket.off(name, done); resolve(); };
        for (const name of ['readable', 'end', 'close']) socket.on(name, done);
      });
    }
    const result = buffer.subarray(0, length);
    buffer = buffer.subarray(length);
    return result;
  };
  const [version, methods] = await read(2);
  if (version !== 5) throw Error('Expected SOCKS5');
  if (!(await read(methods)).includes(0)) { socket.end(Buffer.from([5, 255])); throw Error('Expected no authentication'); }
  socket.write(Buffer.from([5, 0]));
  const [, command, , type] = await read(4);
  let host;
  if (type === 1) host = [...await read(4)].join('.');
  else if (type === 3) host = (await read((await read(1))[0])).toString('latin1');
  else if (type === 4) {
    const groups = (await read(16)).toString('hex').match(/.{4}/g).join(':');
    host = new URL('http://[' + groups + ']').hostname.slice(1, -1);
  } else { socket.end(reply(8)); throw Error('Unknown SOCKS address type'); }
  const port = (await read(2)).readUInt16BE(0);
  if (command !== 1) { socket.end(reply(7)); throw Error('Only SOCKS CONNECT is supported'); }
  if (buffer.length) socket.unshift(buffer);
  return {host, port};
}

// connection(host, port) returns a duplex stream or throws a system error.
export async function socksServer(connection) {
  const sockets = new Set();
  const server = createServer(async socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    let request;
    try { request = await negotiate(socket); }
    catch { if (!socket.writableEnded) socket.destroy(); return; }
    let target;
    try { target = await connection(request.host, request.port); }
    catch (error) { socket.end(reply(FAILURES[error.code] ?? 5)); return; }
    target.on('error', () => {});
    if (socket.destroyed) return target.destroy();
    socket.write(reply(0));
    socket.pipe(target).pipe(socket);
    target.on('close', () => socket.destroy());
    socket.on('close', () => target.destroy());
  });
  server.listen({host:'127.0.0.1', port:0});
  await once(server, 'listening');
  return {
    server:'socks5://127.0.0.1:' + server.address().port,
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}

const PREFIX = '{"method":"Blood.socks.';
export const isTunnelMessage = text => text.startsWith(PREFIX);
const encode = (method, params) => PREFIX + method + '","params":' + JSON.stringify(params) + '}';

// Moves the data of one socket through the shared connection. The other end
// has the same uid. Reading stops while the connection is congested.
function carry(socket, uid, channel) {
  socket.on('data', chunk => {
    channel.send(encode('data', {uid, data:chunk.toString('base64')}));
    if (!channel.congested()) return;
    socket.pause();
    channel.drained().then(() => socket.resume());
  });
  socket.on('end', () => channel.send(encode('end', {uid})));
  socket.on('close', () => channel.send(encode('close', {uid})));
  socket.on('error', () => {});
}

export const channelOf = peer => ({
  send:text => peer.send(text),
  congested:() => peer.socket.writableLength > HIGH_WATER,
  drained:() => peer.socket.destroyed ? Promise.resolve() :
    new Promise(resolve => { peer.socket.once('drain', resolve); peer.socket.once('close', resolve); }),
});

// Server side. The returned open() is a connection made by the client.
export function tunnelServer(channel, Duplex) {
  const streams = new Map(), waiting = new Map();
  let next = 0;
  return {
    open(host, port) {
      const uid = String(++next);
      return new Promise((resolve, reject) => {
        waiting.set(uid, {resolve, reject});
        channel.send(encode('connect', {uid, host, port}));
      });
    },
    receive(text) {
      const {method, params:{uid, data, code}} = JSON.parse(text);
      const kind = method.slice('Blood.socks.'.length);
      const request = waiting.get(uid), stream = streams.get(uid);
      if (kind === 'connected' && request) {
        waiting.delete(uid);
        const created = new Duplex({
          read() {},
          write(chunk, _, done) {
            channel.send(encode('data', {uid, data:chunk.toString('base64')}));
            if (channel.congested()) channel.drained().then(() => done()); else done();
          },
          final(done) { channel.send(encode('end', {uid})); done(); },
          destroy(error, done) { if (streams.delete(uid)) channel.send(encode('close', {uid})); done(error); },
        });
        streams.set(uid, created);
        request.resolve(created);
      } else if (kind === 'failed' && request) {
        waiting.delete(uid);
        request.reject(Object.assign(Error('Connection failed'), {code}));
      } else if (kind === 'data') stream?.push(Buffer.from(data, 'base64'));
      else if (kind === 'end') stream?.push(null);
      else if (kind === 'close' && stream) { streams.delete(uid); stream.destroy(); }
    },
    close() {
      for (const {reject} of waiting.values()) reject(Error('Client has gone'));
      waiting.clear();
      for (const stream of streams.values()) stream.destroy();
      streams.clear();
    },
  };
}

// Client side. The server's idea of the pattern does not matter here.
export function tunnelClient(channel, {pattern, redirectPort}) {
  const matches = hostMatcher(pattern ?? '');
  const sockets = new Map();
  return {
    async receive(text) {
      const {method, params:{uid, host, port, data}} = JSON.parse(text);
      const kind = method.slice('Blood.socks.'.length);
      const socket = sockets.get(uid);
      if (kind === 'connect') {
        try {
          if (!matches(host, port)) throw Object.assign(Error('Host is not exposed'), {code:'EACCES'});
          const created = await dialExposed(host, port, redirectPort);
          sockets.set(uid, created);
          created.on('close', () => sockets.delete(uid));
          channel.send(encode('connected', {uid}));
          carry(created, uid, channel);
        } catch (error) { channel.send(encode('failed', {uid, code:error.code ?? 'ECONNREFUSED'})); }
      } else if (kind === 'data') socket?.write(Buffer.from(data, 'base64'));
      else if (kind === 'end') socket?.end();
      else if (kind === 'close') socket?.destroy();
    },
    close() { for (const socket of sockets.values()) socket.destroy(); },
  };
}
