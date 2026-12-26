import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { request } from '../api.js';

const binary = Buffer.from([0x00, 0x80, 0x0d, 0x0a, 0xff, 0x00]);

async function receiver(t) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req)
      chunks.push(chunk);
    received.push({ headers: req.headers, rawHeaders: req.rawHeaders, body: Buffer.concat(chunks) });
    res.end('received');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  return {
    received,
    async context(options) {
      const context = await request.newContext({ baseURL, timeout: 3000, ...options });
      t.after(() => context.dispose());
      return context;
    },
    async post(context, options) {
      const count = received.length;
      const response = await context.post('/', options);
      assert.equal(await response.text(), 'received');
      assert.equal(received.length, count + 1);
      const data = received.at(-1);
      assert.equal(data.headers['content-length'], String(data.body.length));
      return data;
    },
  };
}

function parseMultipart({ body, headers }) {
  return new Response(body, { headers: { 'content-type': headers['content-type'] } }).formData();
}

async function assertFile(file, name, type, bytes) {
  assert.ok(file instanceof File);
  assert.equal(file.name, name);
  assert.equal(file.type, type);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
}

async function temporaryDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'blood-api-form-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('form encodes ordered FormData fields, URLSearchParams, and an empty form', async t => {
  const server = await receiver(t);
  const context = await server.context();
  const form = new FormData();
  form.append('name', 'one two');
  form.append('other', '');
  form.append('name', 'ü+&=');
  const encoded = await server.post(context, { form });
  assert.equal(encoded.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(encoded.body.toString(), 'name=one+two&other=&name=%C3%BC%2B%26%3D');

  const existing = await server.post(context, { form: new URLSearchParams('tag=a&tag=b') });
  assert.equal(existing.body.toString(), 'tag=a&tag=b');

  const empty = await server.post(context, { form: new FormData() });
  assert.equal(empty.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(empty.body.length, 0);
});

test('form and multipart preserve context and request Content-Type overrides', async t => {
  const server = await receiver(t);
  const context = await server.context({ extraHTTPHeaders: { 'cOnTeNt-TyPe': 'application/x-context' } });

  for (const body of [{ form: { value: 'sample' } }, { multipart: { value: 'sample' } }]) {
    const inherited = await server.post(context, body);
    assert.equal(inherited.headers['content-type'], 'application/x-context');
    const explicit = await server.post(context, { ...body, headers: { 'CONTENT-TYPE': 'application/x-request' } });
    assert.equal(explicit.headers['content-type'], 'application/x-request');
    assert.equal(explicit.rawHeaders.filter((header, i) => i % 2 === 0 && header.toLowerCase() === 'content-type').length, 1);
    assert.ok(explicit.body.includes('sample'));
  }
});

test('multipart FormData keeps repeated text and binary files in entry order', async t => {
  const server = await receiver(t);
  const context = await server.context();
  const multipart = new FormData();
  multipart.append('item', 'first');
  multipart.append('file', new File([binary], 'source.dat', { type: 'application/x-binary' }), 'renamed.dat');
  multipart.append('item', 'second');
  multipart.append('file', new Blob([binary]));
  multipart.append('file', new File([], 'empty.txt'));

  const data = await server.post(context, { multipart });
  assert.match(data.headers['content-type'], /^multipart\/form-data; boundary=\S+$/);
  const fields = [...await parseMultipart(data)];
  assert.deepEqual(fields.map(([name]) => name), ['item', 'file', 'item', 'file', 'file']);
  assert.equal(fields[0][1], 'first');
  assert.equal(fields[2][1], 'second');
  await assertFile(fields[1][1], 'renamed.dat', 'application/x-binary', binary);
  await assertFile(fields[3][1], 'blob', 'application/octet-stream', binary);
  await assertFile(fields[4][1], 'empty.txt', 'text/plain', Buffer.alloc(0));
});

test('multipart records send File, ReadStream ranges, and binary payloads', async t => {
  const server = await receiver(t);
  const context = await server.context();
  const path = join(await temporaryDirectory(t), 'sample.JSON');
  const padded = Buffer.concat([Buffer.from('x'), binary, Buffer.from('y')]);
  await writeFile(path, padded);
  const readStream = createReadStream(Buffer.from(path), { start: 1, end: binary.length, highWaterMark: 2 });

  const data = await server.post(context, { multipart: {
    direct: new File([binary], 'grüße.pdf', { type: 'application/x-direct' }),
    stream: readStream,
    scalar: true,
    pathUrl: createReadStream(pathToFileURL(path)),
    repeatedStream: readStream,
    payload: { name: 'raw.custom', buffer: padded.subarray(1, -1) },
    raw: new Uint8Array(binary).buffer,
    skipped: undefined,
  } });
  const fields = await parseMultipart(data);
  assert.deepEqual([...fields.keys()], ['direct', 'stream', 'scalar', 'pathUrl', 'repeatedStream', 'payload', 'raw']);
  assert.equal(fields.get('scalar'), 'true');
  await assertFile(fields.get('direct'), 'grüße.pdf', 'application/x-direct', binary);
  await assertFile(fields.get('stream'), 'sample.JSON', 'application/json', binary);
  await assertFile(fields.get('pathUrl'), 'sample.JSON', 'application/json', padded);
  await assertFile(fields.get('repeatedStream'), 'sample.JSON', 'application/json', binary);
  await assertFile(fields.get('payload'), 'raw.custom', 'application/octet-stream', binary);
  await assertFile(fields.get('raw'), 'blob', 'application/octet-stream', binary);
  assert.equal(readStream.closed, true);
});

test('multipart disposition escapes quotes and line breaks in names and filenames', async t => {
  const server = await receiver(t);
  const context = await server.context();
  const data = await server.post(context, { multipart: {
    'title"\nline\rend': 'value',
    file: { name: 'report "final"\nnotes\r.txt', mimeType: 'text/plain', buffer: 'hello\nworld' },
  } });
  assert.deepEqual(data.body.toString().split('\r\n').filter(line => line.startsWith('content-disposition:')), [
    'content-disposition: form-data; name="title%22%0D%0Aline%0D%0Aend"',
    'content-disposition: form-data; name="file"; filename="report %22final%22%0Anotes%0D.txt"',
  ]);
  const fields = await parseMultipart(data);
  assert.equal(fields.get('title"\r\nline\r\nend'), 'value');
  assert.equal(await fields.get('file').text(), 'hello\nworld');
});

test('invalid form files, multipart fields and failed streams reject before HTTP', async t => {
  const server = await receiver(t);
  const context = await server.context();
  const form = new FormData();
  form.append('upload', new File([binary], 'wrong.bin'));
  await assert.rejects(context.post('/', { form }), /options\.form\["upload"\].*File.*multipart/);
  await assert.rejects(context.post('/', { form, multipart: {} }), /Only one of/);
  await assert.rejects(context.post('/', { multipart: [] }), /multipart must be a plain object or FormData/);
  await assert.rejects(context.post('/', { multipart: { unsupported: {} } }), /multipart\["unsupported"\].*File.*ReadStream/);
  await assert.rejects(context.post('/', { multipart: { invalid: { name: 'a', buffer: 42 } } }), /multipart\["invalid"\]\.buffer/);
  await assert.rejects(context.post('/', { multipart: {
    invalid: { name: 'a', buffer: binary, mimeType: 'text/plain\r\nX-Part: value' },
  } }), /multipart\["invalid"\].*MIME type/);

  const dir = await temporaryDirectory(t);
  const missing = createReadStream(join(dir, 'missing.bin'));
  await assert.rejects(context.post('/', { multipart: {
    pending: new File([binary], 'first.dat'),
    upload: missing,
  } }), error => {
    assert.match(error.message, /Could not read multipart\["upload"\].*missing\.bin/);
    assert.equal(error.code, 'ENOENT');
    assert.equal(error.cause.code, 'ENOENT');
    return true;
  });

  const path = join(dir, 'encoded.bin');
  await writeFile(path, binary);
  const encoded = createReadStream(path, { encoding: 'utf8' });
  await assert.rejects(context.post('/', { multipart: { encoded } }), /multipart\["encoded"\].*without a text encoding/);
  assert.deepEqual(server.received, []);
  await server.post(context, { multipart: { valid: 'still works' } });
});
