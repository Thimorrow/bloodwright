import { createConnection } from 'node:net';
import { TimeoutError } from './errors.js';

// ADB smart sockets use four ASCII hex digits for byte counts. Read in
// paused mode so that an OKAY and the first service bytes can share a packet.
export function readSocket(socket, length) {
  if (!length) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    function cleanup() {
      socket.off('readable', ready);
      socket.off('close', closed);
      socket.off('end', closed);
    }
    function closed() {
      cleanup();
      reject(socket.errored || Error('Unexpected EOF from ADB'));
    }
    function ready() {
      const data = socket.read(length);
      if (data === null) {
        if (socket.destroyed || socket.readableEnded) closed();
        return;
      }
      cleanup();
      if (data.length !== length) closed();
      else resolve(data);
    }
    socket.on('readable', ready);
    socket.on('close', closed);
    socket.on('end', closed);
    ready();
  });
}

async function message(socket) {
  const size = (await readSocket(socket, 4)).toString();
  if (!/^[\da-f]{4}$/i.test(size)) throw Error('Invalid ADB response length');
  return (await readSocket(socket, parseInt(size, 16))).toString();
}

async function request(socket, command) {
  const size = Buffer.byteLength(command);
  if (size > 0xffff) throw RangeError('ADB command too long');
  socket.write(size.toString(16).padStart(4, '0') + command);
  const status = (await readSocket(socket, 4)).toString();
  if (status === 'FAIL') {
    const error = Error('ADB: ' + await message(socket));
    if (command.startsWith('localabstract:') && /cannot connect|could not connect|failed to connect|connection refused|no such file|closed/i.test(error.message))
      error.code = 'ADB_SOCKET_UNAVAILABLE';
    throw error;
  }
  if (status !== 'OKAY') throw Error('Invalid ADB response status');
}

export function endpoint({host = '127.0.0.1', port = 5037}) {
  if (!['localhost', '127.0.0.1', '::1'].includes(host))
    throw Error('Android requires a loopback ADB host');
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw RangeError('Invalid ADB port');
  // Never resolve a hostname or pass caller-supplied socket options to net.
  return {host:host === 'localhost' ? '127.0.0.1' : host, port};
}

export function writeSocket(socket, data) {
  if (!Buffer.isBuffer(data)) return Promise.reject(TypeError('Expected an Android socket Buffer'));
  if (!socket.writable) return Promise.reject(socket.errored || Error('Android socket closed'));
  return new Promise((resolve, reject) => {
    socket.write(data, error => error ? reject(error) : resolve());
  });
}

function syncHeader(tag, value) {
  const header = Buffer.alloc(8);
  header.write(tag, 0, 'ascii');
  header.writeUInt32LE(value, 4);
  return header;
}

export class Adb {
  #address;
  #transport;
  #sockets = new Set();
  #closed = false;

  constructor(address, transport) {
    this.#address = address;
    this.#transport = transport;
  }

  close() {
    this.#closed = true;
    for (const socket of this.#sockets) socket.destroy(Error('Android device closed'));
  }

  async #run(command, timeout, consume, signal) {
    signal?.throwIfAborted();
    if (this.#closed) throw Error('Android device closed');
    const socket = createConnection(this.#address);
    this.#sockets.add(socket);
    socket.once('close', () => this.#sockets.delete(socket));
    // readSocket() observes socket.errored on close, including during connect.
    socket.on('error', () => {});
    const cancel = () => socket.destroy(signal.reason);
    signal?.addEventListener('abort', cancel, {once:true});
    const timer = timeout && setTimeout(() => socket.destroy(new TimeoutError('ADB timeout after ' + timeout + 'ms')), timeout);
    try {
      if (this.#transport) await request(socket, 'host:transport-id:' + this.#transport);
      await request(socket, command);
      if (consume) return await consume(socket);
      return socket;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (consume) socket.destroy();
    }
  }

  async find(serial, timeout) {
    const list = await this.#run('host:devices-l', timeout, message);
    for (const line of list.split('\n')) {
      const [id, state, ...fields] = line.split(/\s+/);
      if (id !== serial || state !== 'device') continue;
      const transport = fields.find(field => /^transport_id:[1-9]\d*$/.test(field));
      if (!transport) throw Error('Dedicated emulator requires ADB transport IDs');
      return transport.split(':')[1];
    }
  }

  async openShell(command, timeout) {
    if (typeof command !== 'string' || !command.startsWith('shell:') || command.includes('\0'))
      throw Error('Expected an Android shell: service');
    return this.#run(command, timeout);
  }

  async install(content, args, timeout, signal) {
    if (!Buffer.isBuffer(content) || !content.length) throw Error('Expected a non-empty APK');
    if (!Array.isArray(args) || args.at(-1) !== '-S' ||
        args.slice(0, -1).some(arg => !['-r', '-t'].includes(arg)))
      throw Error('Android installation supports -r, -t and a final -S');
    const command = 'shell:cmd package install ' + args.join(' ') + ' ' + content.length;
    return this.#run(command, timeout, async socket => {
      for (let offset = 0; offset < content.length; offset += 65536)
        await writeSocket(socket, content.subarray(offset, offset + 65536));
      let response = '';
      for await (const chunk of socket) {
        response += chunk.toString();
        if (response.length > 65536) throw Error('Unexpected package manager output');
        if (/^Success\s*$/m.test(response)) return;
        if (/^Failure/m.test(response)) break;
      }
      throw Error('androidDevice.installApk: ' + (response.trim() || 'Missing installation result'));
    }, signal);
  }

  async push(content, path, mode, timeout, signal) {
    if (typeof path !== 'string' || !/^\/data\/local\/tmp\/[^,\0]+$/.test(path) ||
        path.slice(1).split('/').some(part => !part || part === '.' || part === '..'))
      throw Error('Expected a file under /data/local/tmp on the dedicated emulator');
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777)
      throw RangeError('Invalid Android file mode');
    const destination = Buffer.from(path + ',' + mode);
    if (destination.length > 1024) throw RangeError('Android file path too long');
    return this.#run('sync:', timeout, async socket => {
      await writeSocket(socket, Buffer.concat([syncHeader('SEND', destination.length), destination]));
      for (let i = 0; i < content.length; i += 65535) {
        const part = content.subarray(i, i + 65535);
        await writeSocket(socket, Buffer.concat([syncHeader('DATA', part.length), part]));
      }
      await writeSocket(socket, syncHeader('DONE', Math.floor(Date.now() / 1000)));
      const reply = await readSocket(socket, 8);
      const tag = reply.toString('ascii', 0, 4);
      const size = reply.readUInt32LE(4);
      if (tag === 'FAIL' && size <= 65536)
        throw Error('androidDevice.push: ' + (await readSocket(socket, size)).toString());
      if (tag !== 'OKAY' || size !== 0) throw Error('Invalid ADB sync reply');
    }, signal);
  }

  openView(name, timeout, signal) {
    return this.#run('localabstract:' + name, timeout, undefined, signal);
  }

  execute(command, timeout, signal) {
    return this.#run(command, timeout, async socket => {
      const chunks = [];
      let size = 0;
      for await (const chunk of socket) {
        size += chunk.length;
        if (size > 64 * 1024 * 1024) throw Error('ADB output exceeds 64 MiB');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }, signal);
  }
}
