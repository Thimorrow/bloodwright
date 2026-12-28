import assert from 'node:assert/strict';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Tracing, installTracing } from '../tracing.js';

function createRecorder(handler = async () => '') {
  const calls = [];
  const request = async (method, value) => {
    calls.push([method, JSON.parse(value)]);
    return handler(method, value);
  };
  return { calls, request };
}

test('installTracing attaches context.tracing and validates arguments', () => {
  const { request } = createRecorder();
  const context = {};
  const tracing = installTracing(context, request);
  assert.ok(tracing instanceof Tracing);
  assert.equal(context.tracing, tracing);

  assert.throws(() => installTracing(null, request), TypeError);
  assert.throws(() => installTracing(undefined, request), TypeError);
  assert.throws(() => installTracing('ctx', request), TypeError);
  assert.throws(() => installTracing({}, null), TypeError);
  assert.throws(() => installTracing({}, 'not-a-fn'), TypeError);
  assert.throws(() => new Tracing(null), TypeError);
});

test('start sends normalized options and returns a disposable that stops tracing', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);

  const d1 = await tracing.start();
  assert.deepEqual(calls.at(-1), ['trace.start', {
    screenshots: false,
    snapshots: false,
    snapshotDom: false,
    snapshotAria: false,
    snapshotScreen: false,
    sources: false,
    live: false,
  }]);
  await d1.dispose();
  assert.deepEqual(calls.at(-1), ['trace.stop', {}]);

  const d2 = await tracing.start({
    name: 'my-trace',
    title: 'Login Flow',
    screenshots: true,
    snapshots: true,
    sources: true,
    live: true,
  });
  assert.deepEqual(calls.at(-1), ['trace.start', {
    name: 'my-trace',
    title: 'Login Flow',
    screenshots: true,
    snapshots: true,
    snapshotDom: true,
    snapshotAria: false,
    snapshotScreen: false,
    sources: true,
    live: true,
  }]);
  await d2[Symbol.asyncDispose]();
  assert.deepEqual(calls.at(-1), ['trace.stop', {}]);

  await tracing.start({ snapshots: false });
  assert.deepEqual(calls.at(-1), ['trace.start', {
    screenshots: false,
    snapshots: false,
    snapshotDom: false,
    snapshotAria: false,
    snapshotScreen: false,
    sources: false,
    live: false,
  }]);

  await tracing.start({ snapshots: { dom: true, aria: true, screen: true } });
  assert.deepEqual(calls.at(-1), ['trace.start', {
    screenshots: false,
    snapshots: true,
    snapshotDom: true,
    snapshotAria: true,
    snapshotScreen: true,
    sources: false,
    live: false,
  }]);

  await tracing.start({ snapshots: { aria: true } });
  assert.deepEqual(calls.at(-1), ['trace.start', {
    screenshots: false,
    snapshots: true,
    snapshotDom: false,
    snapshotAria: true,
    snapshotScreen: false,
    sources: false,
    live: false,
  }]);

  await tracing.start({ snapshots: { dom: false, aria: false, screen: false } });
  assert.deepEqual(calls.at(-1), ['trace.start', {
    screenshots: false,
    snapshots: false,
    snapshotDom: false,
    snapshotAria: false,
    snapshotScreen: false,
    sources: false,
    live: false,
  }]);
});

test('start supports sync Symbol.dispose and suppresses rejection', async () => {
  let failStop = false;
  const { calls, request } = createRecorder(async (method) => {
    if (method === 'trace.stop' && failStop)
      throw new Error('already closed');
    return '';
  });
  const tracing = new Tracing(request);

  const d1 = await tracing.start();
  d1[Symbol.dispose]();
  await Promise.resolve();
  assert.deepEqual(calls.at(-1), ['trace.stop', {}]);

  failStop = true;
  const d2 = await tracing.start();
  assert.doesNotThrow(() => d2[Symbol.dispose]());
  await new Promise(resolve => setImmediate(resolve));
});

test('startChunk and stopChunk handle paths, multi-chunk sequence, and disposal', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);

  await tracing.start({ screenshots: true, snapshots: true });

  await tracing.startChunk({ name: 'c1', title: 'Chunk 1' });
  await tracing.stopChunk({ path: 'traces/chunk1.zip' });

  await tracing.startChunk({ title: 'Chunk 2' });
  const absPath = path.resolve('traces/chunk2.zip');
  await tracing.stopChunk({ path: absPath });

  const d = await tracing.startChunk();
  await d.dispose();

  await tracing.startChunk();
  await tracing.stopChunk({ path: '' });

  await tracing.stop();

  assert.deepEqual(calls, [
    ['trace.start', {
      screenshots: true,
      snapshots: true,
      snapshotDom: true,
      snapshotAria: false,
      snapshotScreen: false,
      sources: false,
      live: false,
    }],
    ['trace.startChunk', { name: 'c1', title: 'Chunk 1' }],
    ['trace.stopChunk', { path: path.resolve('traces/chunk1.zip') }],
    ['trace.startChunk', { title: 'Chunk 2' }],
    ['trace.stopChunk', { path: absPath }],
    ['trace.startChunk', {}],
    ['trace.stopChunk', {}],
    ['trace.startChunk', {}],
    ['trace.stopChunk', {}],
    ['trace.stop', {}],
  ]);
});

test('stop resolves relative paths and omits empty/missing paths', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);

  await tracing.stop();
  await tracing.stop({});
  await tracing.stop({ path: '' });
  await tracing.stop({ path: 'relative/out.zip' });
  const abs = path.resolve('/tmp/exact.zip');
  await tracing.stop({ path: abs });

  assert.deepEqual(calls, [
    ['trace.stop', {}],
    ['trace.stop', {}],
    ['trace.stop', {}],
    ['trace.stop', { path: path.resolve('relative/out.zip') }],
    ['trace.stop', { path: abs }],
  ]);
});

test('group and groupEnd support locations, nesting, and disposables', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);

  await tracing.group('Outer');
  const inner = await tracing.group('Inner', {
    location: { file: 'spec.js', line: 42, column: 7 },
  });
  const fileOnly = await tracing.group('FileOnly', {
    location: { file: 'helper.js' },
  });
  const lineOnly = await tracing.group('LineOnly', {
    location: { file: 'helper.js', line: 0 },
  });
  await lineOnly[Symbol.asyncDispose]();
  await fileOnly.dispose();
  await inner.dispose();
  await tracing.groupEnd();

  assert.deepEqual(calls, [
    ['trace.group', { name: 'Outer' }],
    ['trace.group', { name: 'Inner', location: { file: 'spec.js', line: 42, column: 7 } }],
    ['trace.group', { name: 'FileOnly', location: { file: 'helper.js' } }],
    ['trace.group', { name: 'LineOnly', location: { file: 'helper.js', line: 0 } }],
    ['trace.groupEnd', {}],
    ['trace.groupEnd', {}],
    ['trace.groupEnd', {}],
    ['trace.groupEnd', {}],
  ]);
});

test('validates arguments strictly and throws TypeError without calling request', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);

  // start validation
  await assert.rejects(() => tracing.start(null), TypeError);
  await assert.rejects(() => tracing.start([]), TypeError);
  await assert.rejects(() => tracing.start('bad'), TypeError);
  await assert.rejects(() => tracing.start({ name: 123 }), TypeError);
  await assert.rejects(() => tracing.start({ title: false }), TypeError);
  await assert.rejects(() => tracing.start({ screenshots: 'yes' }), TypeError);
  await assert.rejects(() => tracing.start({ sources: 1 }), TypeError);
  await assert.rejects(() => tracing.start({ live: null }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: 'true' }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: null }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: [] }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: { dom: 'yes' } }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: { aria: 1 } }), TypeError);
  await assert.rejects(() => tracing.start({ snapshots: { screen: {} } }), TypeError);

  // startChunk validation
  await assert.rejects(() => tracing.startChunk(null), TypeError);
  await assert.rejects(() => tracing.startChunk([]), TypeError);
  await assert.rejects(() => tracing.startChunk({ name: 42 }), TypeError);
  await assert.rejects(() => tracing.startChunk({ title: {} }), TypeError);

  // stopChunk / stop validation
  await assert.rejects(() => tracing.stopChunk(null), TypeError);
  await assert.rejects(() => tracing.stopChunk([]), TypeError);
  await assert.rejects(() => tracing.stopChunk({ path: 123 }), TypeError);
  await assert.rejects(() => tracing.stopChunk({ path: null }), TypeError);
  await assert.rejects(() => tracing.stop(null), TypeError);
  await assert.rejects(() => tracing.stop([]), TypeError);
  await assert.rejects(() => tracing.stop({ path: false }), TypeError);

  // group validation
  await assert.rejects(() => tracing.group(123), TypeError);
  await assert.rejects(() => tracing.group(undefined), TypeError);
  await assert.rejects(() => tracing.group('ok', null), TypeError);
  await assert.rejects(() => tracing.group('ok', []), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: null }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: 'file.js' }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: [] }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: {} }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 99 } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', line: 1.5 } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', line: NaN } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', line: Infinity } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', line: '10' } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', column: 2.2 } }), TypeError);
  await assert.rejects(() => tracing.group('ok', { location: { file: 'a.js', column: Infinity } }), TypeError);

  assert.equal(calls.length, 0);
});

test('propagates driver and context errors from bound request', async () => {
  const { request } = createRecorder(async (method) => {
    throw new Error(`${method}: Context is closed`);
  });
  const tracing = new Tracing(request);

  await assert.rejects(() => tracing.start(), /trace\.start: Context is closed/);
  await assert.rejects(() => tracing.startChunk(), /trace\.startChunk: Context is closed/);
  await assert.rejects(() => tracing.stopChunk({ path: 'a.zip' }), /trace\.stopChunk: Context is closed/);
  await assert.rejects(() => tracing.stop(), /trace\.stop: Context is closed/);
  await assert.rejects(() => tracing.group('g'), /trace\.group: Context is closed/);
  await assert.rejects(() => tracing.groupEnd(), /trace\.groupEnd: Context is closed/);
});

test('mock BrowserContext integration preserves sequential queue order and closure check', async () => {
  let tail = Promise.resolve();
  const log = [];
  const context = {
    _closed: false,
    _id: 'ctx-1',
    isClosed() { return this._closed; },
    _run(op) {
      const result = tail.then(op);
      tail = result.catch(() => {});
      return result;
    },
    _send(method, value) {
      if (this.isClosed())
        throw new Error('Context is closed');
      log.push({ phase: 'start', method, context: this._id, value: JSON.parse(value) });
      return new Promise(resolve => {
        setTimeout(() => {
          log.push({ phase: 'end', method });
          resolve('');
        }, method === 'trace.start' ? 15 : 1);
      });
    },
  };

  installTracing(context, (method, value) => context._run(() => context._send(method, value)));

  await Promise.all([
    context.tracing.start({ screenshots: true, snapshots: true }),
    context.tracing.group('step 1', { location: { file: 'test.js', line: 10 } }),
    context.tracing.groupEnd(),
    context.tracing.stop({ path: 'mock.zip' }),
  ]);

  assert.deepEqual(
    log.map(entry => `${entry.phase}:${entry.method}`),
    [
      'start:trace.start', 'end:trace.start',
      'start:trace.group', 'end:trace.group',
      'start:trace.groupEnd', 'end:trace.groupEnd',
      'start:trace.stop', 'end:trace.stop',
    ],
  );
  assert.deepEqual(log.at(-2).value, { path: path.resolve('mock.zip') });

  context._closed = true;
  await assert.rejects(() => context.tracing.start(), /Context is closed/);
});

test('sources are sent only with an exported chunk of a trace which asked for them', async () => {
  const { calls, request } = createRecorder();
  const tracing = new Tracing(request);
  const self = fileURLToPath(import.meta.url);

  await tracing.start({ sources: true });
  await tracing.stopChunk();
  assert.deepEqual(calls.at(-1), ['trace.stopChunk', {}]);
  await tracing.startChunk();
  await tracing.stop({ path: 'out.zip' });
  const sources = calls.at(-1)[1].sources;
  assert.deepEqual(sources.map(source => source.file), [self]);
  assert.match(sources[0].content, /sources are sent only/);

  await tracing.start();
  await tracing.stop({ path: 'out.zip' });
  assert.deepEqual(calls.at(-1), ['trace.stop', { path: path.resolve('out.zip') }]);
});

test('stop and stopChunk report filesystem error codes', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'blood-tracing-'));
  try {
    const blocker = path.join(directory, 'blocker');
    await writeFile(blocker, '');
    const { request } = createRecorder(async method => {
      throw new Error(`${method}: I/O error: File exists: ${blocker}`);
    });
    const tracing = new Tracing(request);
    await assert.rejects(() => tracing.stop({ path: path.join(blocker, 'a.zip') }), { code: 'EEXIST', message: /^EEXIST: trace\.stop:/ });
    await assert.rejects(() => tracing.stopChunk({ path: path.join(blocker, 'a.zip') }), { code: 'EEXIST' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('installTracing sends only sanitized contextOptions and strips secrets', async () => {
  const { calls, request } = createRecorder();
  const context = {
    _baseURL: 'http://localhost:1234/',
    _viewport: { width: 500, height: 600 },
    _isMobile: false,
    _userAgent: 'custom-ua',
    _httpCredentials: { username: 'user', password: 'secret-password' },
    _headers: [{ name: 'x-secret', value: 'secret-header' }],
    _proxy: { server: 'http://user:secret-proxy@proxy:8080' },
    _proxyLogin: ['Proxy-Authorization: secret'],
    storageState: { cookies: [{ name: 'sid', value: 'secret-cookie' }] },
  };
  installTracing(context, request);
  await context.tracing.start();
  const sent = calls[0][1];
  assert.deepEqual(sent.contextOptions, {
    baseURL: 'http://localhost:1234',
    viewport: { width: 500, height: 600 },
    isMobile: false,
    userAgent: 'custom-ua',
  });
  const raw = JSON.stringify(sent);
  assert.ok(!raw.includes('secret-password'));
  assert.ok(!raw.includes('secret-header'));
  assert.ok(!raw.includes('secret-proxy'));
  assert.ok(!raw.includes('secret-cookie'));
  assert.ok(!raw.includes('Proxy-Authorization'));
});

test('installTracing reads contextOptions lazily after installTracing returns', async () => {
  const { calls, request } = createRecorder();
  const context = {};
  installTracing(context, request);
  // Matches BrowserContext construction where apply() runs after installTracing().
  context._baseURL = 'http://localhost:5678/';
  context._viewport = { width: 800, height: 600 };
  context._isMobile = true;
  context._userAgent = 'lazy-ua';
  context._httpCredentials = { username: 'u', password: 'never-leak-this' };
  await context.tracing.start();
  const sent = calls[0][1];
  assert.deepEqual(sent.contextOptions, {
    baseURL: 'http://localhost:5678',
    viewport: { width: 800, height: 600 },
    isMobile: true,
    userAgent: 'lazy-ua',
  });
  assert.ok(!JSON.stringify(sent).includes('never-leak-this'));
});

test('installTracing preserves subpath baseURL and omits empty contextOptions', async () => {
  const rec1 = createRecorder();
  const withSubpath = {
    _baseURL: 'http://localhost:1234/app/',
  };
  installTracing(withSubpath, rec1.request);
  await withSubpath.tracing.start();
  assert.deepEqual(rec1.calls[0][1].contextOptions, {
    baseURL: 'http://localhost:1234/app/',
  });

  const rec2 = createRecorder();
  const emptyCtx = {
    _httpCredentials: { username: 'u', password: 'hidden' },
    _viewport: null,
    _isMobile: false,
  };
  installTracing(emptyCtx, rec2.request);
  await emptyCtx.tracing.start();
  assert.equal('contextOptions' in rec2.calls[0][1], false);
});

test('trace names stay inside the selected traces directory', async () => {
  const {request, calls} = createRecorder();
  const tracing = new Tracing(request);
  for (const name of ['.', '..', '../other', 'nested/name', 'nested\\name', 'zero\0byte']) {
    await assert.rejects(tracing.start({name}), /trace file name/);
    await assert.rejects(tracing.startChunk({name}), /trace file name/);
  }
  assert.deepEqual(calls, []);
});
