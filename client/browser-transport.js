// Keep the connection helper independent of the browser and CLI modules.
// It must open the socket within the caller's connection timeout.
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';
import { channelOf, hostMatcher, isTunnelMessage, tunnelClient } from './socks.js';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 256 * 1024 * 1024;
export const acceptKey = key => createHash('sha1').update(key + GUID).digest('base64');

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

// ------------------------------------------------------- Transport helper

// Copy messages between the Blood driver's NUL framed pipe and the server.
function transport() {
  const {endpoint, address, headers = {}, timeout = 30000, exposeNetwork, redirectPort} = JSON.parse(process.env.BLOOD_BROWSER_SETUP);
  const write = text => process.stdout.write(text + '\0');
  const report = (method, reason = '') => write(JSON.stringify({method:'Transport.' + method, params:{reason}}));
  let finished = false, peer, tunnel, queue = [], input = [];
  function finish(reason) {
    if (finished) return;
    finished = true;
    if (reason !== undefined) report('closed', reason);
    process.stdout.end(() => process.exit(0));
  }
  process.stdout.on('error', () => process.exit(0));

  const pipe = !/^wss?:/.test(endpoint);
  const url = pipe ? undefined : new URL(endpoint);
  // Query strings can hold credentials. Keep them out of errors and logs.
  const shown = pipe ? endpoint : url.origin + url.pathname;
  const fail = text => finish('<ws connecting> ' + shown + '\n<ws error> ' + text);
  const key = randomBytes(16).toString('base64');
  const request = (url?.protocol === 'wss:' ? https : http).request({
    ...(pipe ? {socketPath:endpoint, path:'/'} :
      {host:address ?? url.hostname.replace(/^\[|\]$/g, ''), servername:address && url.hostname, port:url.port, path:url.pathname + url.search}),
    agent:false,
    headers:{...(address && {Host:url.host}), ...headers, Connection:'Upgrade', Upgrade:'websocket', 'Sec-WebSocket-Key':key, 'Sec-WebSocket-Version':'13'},
  });
  const timer = timeout && setTimeout(() => finish('Timeout ' + timeout + 'ms exceeded while connecting to ' + shown), timeout);
  request.on('error', error => fail(error.message || error.code));
  request.on('response', response => {
    let body = (response.headersDistinct['x-playwright-debug-log'] ?? []).map(line => line + '\n').join('');
    response.setEncoding('utf8');
    const done = () => fail(response.statusCode + ' ' + response.statusMessage + '\n' + body);
    response.on('data', chunk => { if ((body += chunk).length > 65536) done(); });
    response.on('end', done);
  });
  request.on('upgrade', (response, socket, head) => {
    clearTimeout(timer);
    if (response.headers['sec-websocket-accept'] !== acceptKey(key)) return fail('Invalid Sec-WebSocket-Accept');
    peer = new WebSocketPeer(socket, {client:true, head});
    if (exposeNetwork !== undefined) tunnel = tunnelClient(channelOf(peer), {pattern:exposeNetwork, redirectPort});
    peer.on('message', text => {
      if (!isTunnelMessage(text)) write(text);
      else void tunnel?.receive(text);
    });
    peer.on('close', (code, reason) => finish(reason || 'WebSocket closed with code ' + code));
    report('opened', JSON.stringify({
      guid:response.headers['x-blood-browser-id'],
      logs:response.headersDistinct['x-playwright-debug-log'] ?? [],
      attachments:response.headersDistinct['x-playwright-attachment'] ?? [],
    }));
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
