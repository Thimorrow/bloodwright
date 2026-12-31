import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ZipArchive, ZipWriter } from '../har-zip.js';
import { captures, validateCaptures } from '../project-artifacts.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'blood-artifacts-test-'));
}

function makeInfo(dir, overrides = {}) {
  return {
    title: 'sample test',
    retry: 0,
    status: 'passed',
    expectedStatus: 'passed',
    timeout: 30_000,
    annotations: [],
    attachments: [],
    _startedAt: 1_700_000_000_000,
    _steps: [],
    outputPath(...segments) {
      mkdirSync(dir, { recursive: true });
      return join(dir, ...segments);
    },
    ...overrides,
  };
}

function makeMockContext(onStart, onStop) {
  let closed = false;
  const ctx = {
    isClosed: () => closed,
    pages: () => [],
    tracing: {
      start: async opts => { await onStart?.(opts); },
      stop: async opts => { await onStop?.(opts); },
    },
    async close() {
      if (ctx._stopTestCapture) {
        const stop = ctx._stopTestCapture;
        ctx._stopTestCapture = undefined;
        await stop();
      }
      closed = true;
    },
  };
  return ctx;
}

async function writeMinimalLibraryZip(path, { extraEntries = [], compressed = false } = {}) {
  const writer = new ZipWriter();
  const contextLine = JSON.stringify({
    version: 10,
    type: 'context-options',
    origin: 'library',
    browserName: 'chromium',
    platform: 'linux',
    wallTime: 1_700_000_000_010,
    monotonicTime: 100,
    options: { viewport: { width: 800, height: 600 } },
  });
  if (compressed) {
    await writer.add('trace.trace', Buffer.from(contextLine + '\n'));
    await writer.add('trace.network', Buffer.alloc(0));
    for (const [name, data] of extraEntries)
      await writer.add(name, Buffer.from(data));
    writeFileSync(path, Buffer.concat([...writer.output()]));
  } else {
    await writer.add('trace.trace', Buffer.from(contextLine + '\n'));
    await writer.add('trace.network', Buffer.alloc(0));
    for (const [name, data] of extraEntries)
      await writer.add(name, Buffer.from(data));
    writeFileSync(path, Buffer.concat([...writer.output()]));
  }
}

async function readTraceLines(zipPath, entryName = 'test.trace') {
  const zip = await ZipArchive.open(zipPath);
  const content = (await zip.read(entryName, 1 << 24)).toString('utf8');
  return {
    names: zip.names(),
    zip,
    events: content.split('\n').filter(Boolean).map(line => JSON.parse(line)),
  };
}

test('validateCaptures validates modes and rejects unknown modes/options', () => {
  assert.doesNotThrow(() => validateCaptures({ trace: 'on', video: 'off', screenshot: 'only-on-failure' }));
  assert.doesNotThrow(() => validateCaptures({ trace: { mode: 'retain-on-failure-and-retries', sources: false, attachments: false }, video: 'retry-with-video', screenshot: 'on-first-failure' }));
  assert.throws(() => validateCaptures({ trace: 'bogus' }), /Unsupported trace mode/);
  assert.throws(() => validateCaptures({ screenshot: 'bogus' }), /Unsupported screenshot mode/);
  assert.throws(() => validateCaptures({ video: { mode: 'on', bogus: true } }), /Unsupported video option/);
});

test('start defaults screenshots, snapshots, sources to true and strips attachments option', async () => {
  const dir = makeTempDir();
  try {
    const startCalls = [];
    const info = makeInfo(dir);
    const cap = captures(info, dir);
    const ctx = makeMockContext(opts => startCalls.push(opts));

    const stop = await cap.start(ctx, { mode: 'on', attachments: false, snapshots: { dom: true, aria: true, screen: true } }, 'off');
    assert.deepEqual(startCalls, [{
      title: 'sample test',
      screenshots: true,
      snapshots: { dom: true, aria: true, screen: true },
      sources: true,
    }]);
    await stop();

    const startCalls2 = [];
    const cap2 = captures(makeInfo(dir), dir);
    const ctx2 = makeMockContext(opts => startCalls2.push(opts));
    const stop2 = await cap2.start(ctx2, { mode: 'on', sources: false }, 'off');
    assert.deepEqual(startCalls2, [{
      title: 'sample test',
      screenshots: true,
      snapshots: true,
      sources: false,
    }]);
    await stop2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start attaches idempotent _stopTestCapture so closing context before failure retains trace', async () => {
  const dir = makeTempDir();
  try {
    for (const [mode, retry, expectFile] of [
      ['retain-on-failure', 0, true],
      ['retain-on-first-failure', 0, true],
      ['retain-on-first-failure', 1, false],
    ]) {
      const sub = join(dir, `${mode}-${retry}`);
      const info = makeInfo(sub, { retry, status: 'failed' });
      const cap = captures(info, dir);
      let stopCalls = 0;
      const ctx = makeMockContext(null, async ({ path }) => {
        stopCalls++;
        await writeMinimalLibraryZip(path);
      });
      const stop = await cap.start(ctx, mode, 'off');
      assert.equal(ctx._stopTestCapture, stop);

      await ctx.close();
      await stop();
      await stop();
      assert.equal(stopCalls, expectFile ? 1 : 0);

      cap.finish({ ok: false });
      assert.equal(existsSync(join(sub, 'trace.zip')), expectFile);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start preserves an already attached _stopTestCapture', async () => {
  const dir = makeTempDir();
  try {
    const info = makeInfo(dir);
    const cap = captures(info, dir);
    const existing = async () => {};
    const ctx = makeMockContext();
    ctx._stopTestCapture = existing;
    const stop = await cap.start(ctx, 'on', 'off');
    assert.equal(ctx._stopTestCapture, existing);
    await stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish does not create trace.zip when passing for non-retained modes', () => {
  const dir = makeTempDir();
  try {
    for (const mode of ['off', 'retain-on-failure', 'on-first-retry', 'on-all-retries', 'retain-on-first-failure', 'retain-on-failure-and-retries']) {
      const sub = join(dir, mode);
      const info = makeInfo(sub, { retry: 0, project: { use: { trace: mode } } });
      const cap = captures(info, dir);
      cap.finish({ ok: true });
      assert.equal(existsSync(join(sub, 'trace.zip')), false, `mode=${mode} should not create trace.zip`);
      assert.equal(info.attachments.length, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish writes standalone test.trace with timeout, annotations, steps, params, subtitle, stack, and errors', async () => {
  const dir = makeTempDir();
  try {
    const specFile = join(dir, 'a.spec.ts');
    writeFileSync(specFile, 'test("pass", () => {});\n');
    const info = makeInfo(dir, {
      file: specFile,
      timeout: 120_000,
      annotations: [
        { type: 'note1', description: 'static annotation', location: { file: specFile, line: 1, column: 1 } },
        { type: 'note2', description: 'dynamic annotation' },
        { type: 'note3' },
      ],
      _steps: [
        {
          category: 'test.step',
          title: 'my step',
          subtitle: 'my subtitle',
          params: { foo: 'bar' },
          startTime: new Date(1_700_000_000_100),
          duration: 15,
          location: { file: specFile, line: 4, column: 9 },
          steps: [
            {
              category: 'expect',
              title: 'Expect "toBe"',
              params: { expected: '1' },
              startTime: new Date(1_700_000_000_105),
              duration: 2,
              location: { file: specFile, line: 5, column: 10 },
            },
          ],
        },
      ],
      project: { use: { trace: 'on' } },
    });
    const cap = captures(info, dir);
    cap.finish({ ok: false, errors: [new ReferenceError('undefinedVariable1 is not defined'), 'oh no!', { message: 'undefinedVariable1 is not defined' }, new ReferenceError('undefinedVariable1 is not defined')] });

    const zipPath = join(dir, 'trace.zip');
    assert.equal(existsSync(zipPath), true);
    assert.deepEqual(info.attachments, [{ name: 'trace', contentType: 'application/zip', path: zipPath }]);

    const { names, events } = await readTraceLines(zipPath, 'test.trace');
    assert.equal(names.filter(n => n.startsWith('src/')).length, 1);

    const opts = events.find(e => e.type === 'context-options');
    assert.equal(opts.origin, 'testRunner');
    assert.equal(opts.browserName, '');
    assert.equal(opts.testTimeout, 120_000);
    assert.deepEqual(opts.annotations, [
      { type: 'note1', description: 'static annotation' },
      { type: 'note2', description: 'dynamic annotation' },
      { type: 'note3' },
    ]);

    const befores = events.filter(e => e.type === 'before');
    assert.equal(befores.length, 2);
    assert.equal(befores[0].title, 'my step');
    assert.equal(befores[0].subtitle, 'my subtitle');
    assert.deepEqual(befores[0].params, { foo: 'bar' });
    assert.deepEqual(befores[0].stack, [{ file: specFile, line: 4, column: 9 }]);
    assert.equal(befores[1].parentId, befores[0].callId);
    assert.deepEqual(befores[1].params, { expected: '1' });

    const errors = events.filter(e => e.type === 'error');
    assert.deepEqual(errors.map(e => e.message), [
      'ReferenceError: undefinedVariable1 is not defined',
      "'oh no!'",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish augments library trace.zip with attachments and respects attachments:false and sources:false', async () => {
  const dir = makeTempDir();
  try {
    const specFile = join(dir, 'a.spec.ts');
    writeFileSync(specFile, 'test("att", () => {});\n');

    // Case 1: defaults (attachments included, sources included)
    const sub1 = join(dir, 'with-defaults');
    const info1 = makeInfo(sub1, {
      file: specFile,
      attachments: [
        { name: 'foo', contentType: 'text/plain', body: Buffer.from('bar') },
        { name: 'missing', contentType: 'image/png', path: join(dir, 'does-not-exist.png') },
      ],
      _steps: [
        {
          category: 'test.attach',
          title: 'Attach "foo"',
          startTime: new Date(1_700_000_000_050),
          duration: 1,
          attachmentIndices: [0],
        },
        {
          category: 'test.attach',
          title: 'Attach "missing"',
          startTime: new Date(1_700_000_000_055),
          duration: 1,
          attachmentIndices: [1],
        },
      ],
    });
    const cap1 = captures(info1, dir);
    const ctx1 = makeMockContext(null, async ({ path }) => {
      await writeMinimalLibraryZip(path, { compressed: true });
    });
    const stop1 = await cap1.start(ctx1, 'on', 'off');
    await stop1();
    cap1.finish({ ok: true });

    const { names: names1, zip: zip1, events: events1 } = await readTraceLines(join(sub1, 'trace.zip'), 'test.trace');
    assert.ok(names1.includes('trace.trace'));
    assert.ok(names1.includes('test.trace'));
    assert.equal(names1.filter(n => n.startsWith('src/')).length, 1);
    const attEntries1 = names1.filter(n => n.startsWith('attachments/'));
    assert.equal(attEntries1.length, 1);
    assert.equal((await zip1.read(attEntries1[0], 1024)).toString('utf8'), 'bar');
    const afters1 = events1.filter(e => e.type === 'after');
    assert.equal(afters1[0].attachments.length, 1);
    assert.equal(afters1[0].attachments[0].name, 'foo');
    assert.equal(afters1[0].attachments[0].file, attEntries1[0]);
    assert.equal(afters1[1].attachments, undefined);

    // Case 2: opt out of attachments and sources
    const sub2 = join(dir, 'opted-out');
    const info2 = makeInfo(sub2, {
      file: specFile,
      attachments: [{ name: 'foo', contentType: 'text/plain', body: Buffer.from('bar') }],
      _steps: [
        {
          category: 'test.attach',
          title: 'Attach "foo"',
          startTime: new Date(1_700_000_000_050),
          duration: 1,
          attachmentIndices: [0],
        },
      ],
    });
    const cap2 = captures(info2, dir);
    const ctx2 = makeMockContext(null, async ({ path }) => {
      await writeMinimalLibraryZip(path);
    });
    const stop2 = await cap2.start(ctx2, { mode: 'on', attachments: false, sources: false }, 'off');
    await stop2();
    cap2.finish({ ok: true });

    const { names: names2, events: events2 } = await readTraceLines(join(sub2, 'trace.zip'), 'test.trace');
    assert.equal(names2.filter(n => n.startsWith('attachments/')).length, 0);
    assert.equal(names2.filter(n => n.startsWith('src/')).length, 0);
    assert.equal(events2.filter(e => e.type === 'after')[0].attachments, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish emits Attach steps for unlinked attachments and captured screenshots', async () => {
  const dir = makeTempDir();
  try {
    const info = makeInfo(dir, {
      attachments: [
        { name: 'direct', contentType: 'text/plain', body: Buffer.from('hello') },
        { name: 'screenshot', contentType: 'image/png', path: join(dir, 'missing.png') },
      ],
      project: { use: { trace: 'on' } },
    });
    const cap = captures(info, dir);
    cap.finish({ ok: true });
    const { names, events } = await readTraceLines(join(dir, 'trace.zip'), 'test.trace');
    const befores = events.filter(e => e.type === 'before');
    assert.deepEqual(befores.map(b => b.title), ['Attach "direct"', 'Attach "screenshot"']);
    const afters = events.filter(e => e.type === 'after');
    assert.equal(afters[0].attachments.length, 1);
    assert.equal(afters[0].attachments[0].name, 'direct');
    assert.equal(afters[1].attachments, undefined);
    assert.equal(names.filter(n => n.startsWith('attachments/')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finish respects test.use trace:off overriding project use.trace:on', async () => {
  const dir = makeTempDir();
  try {
    const info = makeInfo(dir, { project: { use: { trace: 'on' } } });
    const cap = captures(info, dir);
    const ctx = makeMockContext();
    const stop = await cap.start(ctx, 'off', 'off');
    await stop();
    cap.finish({ ok: true });
    assert.equal(existsSync(join(dir, 'trace.zip')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed trace merge retains every original archive', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const info = makeInfo(dir);
  const capture = captures(info, dir);
  for (const content of ['first', 'second']) {
    const stop = await capture.start(makeMockContext(null, ({path}) => writeFileSync(path, content)), 'on', 'off');
    await stop();
  }
  capture.finish({ok:true});
  assert.deepEqual(info.attachments.map(item => readFileSync(item.path, 'utf8')), ['first', 'second']);
});
