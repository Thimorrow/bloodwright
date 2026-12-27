import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { createFileChooser, installUploads, normalizeUploadPayload } from '../uploads.js';

function createMockRequest() {
  const calls = [];
  const request = async (method, selector, value) => {
    calls.push({ method, selector, value: value ? JSON.parse(value) : null });
    return '{"count":0,"mode":"clear"}';
  };
  return { calls, request };
}

test('normalizeUploadPayload resolves paths, clears, and encodes payloads with MIME inference', () => {
  assert.deepEqual(normalizeUploadPayload([]), { kind: 'clear' });
  assert.deepEqual(normalizeUploadPayload([], { timeout: 500 }), { kind: 'clear', timeout: 500 });

  assert.deepEqual(normalizeUploadPayload('relative/a.txt'), {
    kind: 'paths',
    paths: [resolve('relative/a.txt')],
  });

  const absolute = resolve('/abs/a.txt');
  assert.deepEqual(normalizeUploadPayload([absolute, 'rel/b.png']), {
    kind: 'paths',
    paths: [absolute, resolve('rel/b.png')],
  });

  const payload = normalizeUploadPayload({
    name: 'notes.CSV',
    buffer: Buffer.from('a,b\n1,2'),
    lastModifiedMs: 1700000000000,
  });
  assert.deepEqual(payload, {
    kind: 'payloads',
    payloads: [
      {
        name: 'notes.CSV',
        mimeType: 'text/csv',
        buffer: Buffer.from('a,b\n1,2').toString('base64'),
        lastModifiedMs: 1700000000000,
      },
    ],
  });

  const custom = normalizeUploadPayload([
    { name: 'blob.bin', mimeType: 'application/x-test', buffer: new Uint8Array([1, 2, 3]) },
  ]);
  assert.equal(custom.payloads[0].mimeType, 'application/x-test');
  assert.equal(custom.payloads[0].buffer, Buffer.from([1, 2, 3]).toString('base64'));
});

test('normalizeUploadPayload rejects invalid inputs and oversized payloads', () => {
  assert.throws(() => normalizeUploadPayload(['a.txt', { name: 'b.txt', buffer: Buffer.from('x') }]), /cannot be mixed/);
  assert.throws(() => normalizeUploadPayload('bad\0path'), /NUL/);
  assert.throws(() => normalizeUploadPayload({ name: '../escape.txt', buffer: Buffer.from('x') }), /traversal/);
  assert.throws(() => normalizeUploadPayload({ name: '/abs.txt', buffer: Buffer.from('x') }), /relative/);
  assert.throws(() => normalizeUploadPayload([], { timeout: -1 }), /timeout/);
  assert.throws(
    () => normalizeUploadPayload({ name: 'huge.bin', buffer: Buffer.alloc(17 * 1024 * 1024) }),
    /16 MiB/
  );
  assert.throws(
    () => normalizeUploadPayload({ name: 'too-big.bin', buffer: Buffer.alloc(51 * 1024 * 1024) }),
    /50Mb/
  );
});

test('installUploads attaches page methods and FileChooser hook contract without a second event hub', async () => {
  const { calls, request } = createMockRequest();
  const page = {};
  const hooks = installUploads(page, request);

  assert.equal(typeof page.setInputFiles, 'function');
  assert.equal(typeof page._setFileChooserIntercept, 'function');
  assert.equal(typeof page._createFileChooser, 'function');
  assert.equal(page.on, undefined);
  assert.equal(hooks.setInputFiles, page.setInputFiles);

  await page.setInputFiles('#single', 'foo.txt', { timeout: 1200 });
  await page._setFileChooserIntercept(true);

  const crChooser = page._createFileChooser({ mode: 'selectMultiple', backendNodeId: 77 });
  assert.equal(crChooser.page(), page);
  assert.equal(crChooser.isMultiple(), true);
  await crChooser.setFiles({ name: 'hello.txt', buffer: Buffer.from('hi') });

  const ffChooser = createFileChooser(page, request, { objectId: 'obj-1', multiple: false });
  assert.equal(ffChooser.isMultiple(), false);
  await ffChooser.setFiles([]);
  await ffChooser.dispose();
  // Calling dispose twice is a no-op.
  await ffChooser.dispose();
  await assert.rejects(() => ffChooser.setFiles([]), /disposed/);

  assert.deepEqual(calls, [
    {
      method: 'upload.setInputFiles',
      selector: '#single',
      value: { kind: 'paths', paths: [resolve('foo.txt')], timeout: 1200 },
    },
    {
      method: 'upload.setInterceptFileChooser',
      selector: '',
      value: { enabled: true },
    },
    {
      method: 'upload.setChooserFiles',
      selector: '',
      value: {
        kind: 'payloads',
        payloads: [{ name: 'hello.txt', mimeType: 'text/plain', buffer: Buffer.from('hi').toString('base64') }],
        target: { backendNodeId: 77 },
      },
    },
    {
      method: 'upload.setChooserFiles',
      selector: '',
      value: { kind: 'clear', target: { objectId: 'obj-1' } },
    },
    {
      method: 'upload.releaseChooser',
      selector: '',
      value: { objectId: 'obj-1', chooserRef: '' },
    },
  ]);
});

test('FileChooser rejects invalid targets and release:true marks chooser disposed', async () => {
  const { calls, request } = createMockRequest();
  const page = {};
  installUploads(page, request);
  assert.throws(() => page._createFileChooser({}), /requires backendNodeId/);
  const chooser = page._createFileChooser({ objectId: 'obj-9', mode: 'selectSingle' });
  await chooser.setFiles([], { release: true });
  await assert.rejects(() => chooser.setFiles([]), /disposed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].value.release, true);
});

test('FileChooser.element() lazily resolves backendNodeId and forwards page default timeout', async () => {
  const calls = [];
  const request = async (method, selector, value) => {
    calls.push({ method, selector, value: value ? JSON.parse(value) : null });
    if (method === 'upload.resolveChooserElement') {
      return JSON.stringify({ id: 'fc:1:', isElement: true, tagName: 'input', preview: 'JSHandle@node' });
    }
    if (method === 'handle.call') {
      return JSON.stringify({ ok: true, value: 'ok' });
    }
    return '{"count":1,"mode":"paths"}';
  };
  const page = { _timeout: 450 };
  installUploads(page, request);

  await page.setInputFiles('#f', 'a.txt');
  assert.equal(calls[0].value.timeout, 450);

  const chooser = page._createFileChooser({ backendNodeId: 12, mode: 'selectSingle' });
  const el = chooser.element();
  assert.equal(el, chooser.element());
  assert.equal(el.asElement(), el);
  assert.equal(await el.evaluate(n => n.tagName), 'ok');
  assert.equal(calls[1].method, 'upload.resolveChooserElement');
  assert.deepEqual(calls[1].value, { target: { backendNodeId: 12 } });
  assert.equal(calls[2].method, 'handle.call');

  const remoteCalls = [];
  const remotePage = {
    _remoteHandle(remote, preview) {
      remoteCalls.push({ remote, preview });
      return { kind: 'remote', remote };
    },
  };
  installUploads(remotePage, request);
  const remoteChooser = remotePage._createFileChooser({ objectId: 'wk-5', multiple: true });
  assert.equal(remoteChooser.element().kind, 'remote');
  assert.deepEqual(remoteCalls, [{ remote: { objectId: 'wk-5', subtype: 'node' }, preview: 'JSHandle@node' }]);
});
