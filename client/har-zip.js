// The small ZIP subset used by HAR archives. An archive is untrusted input:
// names never reach the file system and every size is checked before inflating.
import { readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32, createDeflateRaw, deflateRaw, inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw), deflate = promisify(deflateRaw);
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const UTF8_NAME = 0x800;

function checkName(name) {
  if (name.includes('\\')) throw Error('invalid characters in fileName: ' + name);
  if (/^[a-zA-Z]:|^\//.test(name)) throw Error('absolute path: ' + name);
  if (name.split('/').includes('..')) throw Error('invalid relative path: ' + name);
}

function findDirectory(data) {
  // The end record is followed by a comment of at most 65535 bytes.
  for (let i = data.length - 22; i >= Math.max(0, data.length - 22 - 0xffff); i--) {
    if (data.readUInt32LE(i) === 0x06054b50 && i + 22 + data.readUInt16LE(i + 20) === data.length)
      return {count:data.readUInt16LE(i + 10), offset:data.readUInt32LE(i + 16), end:i};
  }
  throw Error('Invalid ZIP archive: end of central directory not found');
}

export class ZipArchive {
  #data;
  #entries = new Map();

  static async open(path) {
    const {size} = await stat(path);
    if (size > MAX_ARCHIVE_BYTES) throw RangeError('HAR archive exceeds 1 GiB: ' + path);
    return new ZipArchive(await readFile(path));
  }

  constructor(data) {
    this.#data = data;
    const {count, offset, end} = findDirectory(data);
    if (count === 0xffff || offset === 0xffffffff) throw Error('ZIP64 archives are not supported');
    let at = offset;
    for (let i = 0; i < count; i++) {
      if (at + 46 > end || data.readUInt32LE(at) !== 0x02014b50) throw Error('Invalid ZIP archive: bad central directory');
      const next = at + 46 + data.readUInt16LE(at + 28) + data.readUInt16LE(at + 30) + data.readUInt16LE(at + 32);
      if (next > end) throw Error('Invalid ZIP archive: truncated central directory');
      const name = data.toString('utf8', at + 46, at + 46 + data.readUInt16LE(at + 28));
      checkName(name);
      this.#entries.set(name, {
        flags:data.readUInt16LE(at + 8), method:data.readUInt16LE(at + 10), crc:data.readUInt32LE(at + 16),
        packed:data.readUInt32LE(at + 20), size:data.readUInt32LE(at + 24), offset:data.readUInt32LE(at + 42),
      });
      at = next;
    }
  }

  names() { return [...this.#entries.keys()]; }

  async read(name, limit) {
    const entry = this.#entries.get(name);
    if (!entry) throw Error(name + ' not found in HAR archive');
    if (entry.flags & 1) throw Error('Encrypted ZIP entries are not supported: ' + name);
    if (entry.size > limit) throw RangeError('ZIP entry exceeds ' + limit + ' bytes: ' + name);
    const data = this.#data;
    if (entry.offset + 30 > data.length || data.readUInt32LE(entry.offset) !== 0x04034b50)
      throw Error('Invalid ZIP entry: ' + name);
    // The local name and extra field may differ from the central directory.
    const start = entry.offset + 30 + data.readUInt16LE(entry.offset + 26) + data.readUInt16LE(entry.offset + 28);
    if (start + entry.packed > data.length) throw Error('Truncated ZIP entry: ' + name);
    const packed = data.subarray(start, start + entry.packed);
    let body;
    if (entry.method === 0) body = Buffer.from(packed);
    // Never inflate beyond the declared size, which is already within the limit.
    else if (entry.method === 8) body = await inflate(packed, {maxOutputLength:Math.max(1, entry.size)});
    else throw Error('Unsupported ZIP compression method ' + entry.method + ': ' + name);
    if (body.length !== entry.size || crc32(body) !== entry.crc) throw Error('Corrupt ZIP entry: ' + name);
    return body;
  }
}

// Collects compressed entries in memory. The caller decides where they go.
export class ZipWriter {
  #entries = [];

  async add(name, body) {
    this.#entries.push({name, crc:crc32(body), size:body.length, chunks:[await deflate(body)]});
  }

  // One entry may be larger than the longest JavaScript string.
  async addChunks(name, parts) {
    const stream = createDeflateRaw(), chunks = [];
    const done = new Promise((resolve, reject) => {
      stream.on('data', chunk => chunks.push(chunk)).on('end', resolve).on('error', reject);
    });
    let crc = 0, size = 0;
    for (const part of parts) {
      const body = Buffer.from(part);
      crc = crc32(body, crc);
      size += body.length;
      if (!stream.write(body)) await new Promise(resolve => stream.once('drain', resolve));
    }
    stream.end();
    await done;
    this.#entries.push({name, crc, size, chunks});
  }

  * output() {
    if (this.#entries.length >= 0xffff) throw RangeError('HAR archive has too many entries');
    const directory = [];
    let offset = 0;
    for (const {name, crc, size, chunks} of this.#entries) {
      const path = Buffer.from(name);
      const packed = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      if (Math.max(size, offset + packed) >= 0xffffffff) throw RangeError('HAR archive exceeds 4 GiB');
      const header = Buffer.alloc(30);
      header.writeUInt32LE(0x04034b50, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(UTF8_NAME, 6);
      header.writeUInt16LE(8, 8);
      header.writeUInt16LE(0x21, 12); // 1980-01-01, the format has no empty date
      header.writeUInt32LE(crc, 14);
      header.writeUInt32LE(packed, 18);
      header.writeUInt32LE(size, 22);
      header.writeUInt16LE(path.length, 26);
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(20, 4);
      header.copy(central, 6, 4, 30);
      central.writeUInt32LE(offset, 42);
      directory.push(central, path);
      yield header;
      yield path;
      yield* chunks;
      offset += 30 + path.length + packed;
    }
    const index = Buffer.concat(directory);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.#entries.length, 8);
    end.writeUInt16LE(this.#entries.length, 10);
    end.writeUInt32LE(index.length, 12);
    end.writeUInt32LE(offset, 16);
    yield index;
    yield end;
  }
}
