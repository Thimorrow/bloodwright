import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  Debugger,
  captureLocation,
  collapseNewlines,
  formatCallTitle,
  installDebugger,
  installDebuggerPage,
  matchesLocation,
  parseStackLocation,
} from '../debugger.js';

function createFakeContext() {
  const ctx = {
    close: async () => 'closed',
    tracing: {
      start: async () => {},
      stop: async () => {},
      startChunk: async () => {},
      stopChunk: async () => {},
    },
  };
  const dbg = installDebugger(ctx);
  return { ctx, dbg };
}

function createFakePage(ctx, overrides = {}) {
  const page = {
    _context: ctx,
    _wrapApiCall: (fn, opts) => ctx.debugger._wrapApiCall(fn, opts),
    boundingBox: async () => ({ x: 40, y: 60, width: 100, height: 40 }),
    click: async (selector, options) => ({ clicked: selector, options }),
    dblclick: async function(selector, options) { return this.click(selector, { ...options, clickCount: 2 }); },
    content: async () => '<div>ok</div>',
    isChecked: async () => { throw new Error('Error: Not a checkbox or radio button'); },
    waitForEvent: async () => ({ type: 'console' }),
    close: async () => 'page-closed',
    keyboard: {
      type: async text => text,
      press: async key => key,
    },
    ...overrides,
  };
  installDebuggerPage(page);
  return page;
}

function onceEvent(emitter, name) {
  return new Promise(resolve => emitter.once(name, resolve));
}

test('requestPause, pausedDetails, resume, and pausedstatechanged', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  assert.equal(dbg.pausedDetails(), null);
  await dbg.requestPause();

  const clickPromise = page.click('div');
  await onceEvent(dbg, 'pausedstatechanged');

  const details = dbg.pausedDetails();
  assert.ok(details);
  assert.equal(details.title, "Click locator('div')");
  assert.ok(details.location?.file?.includes('debugger.test.js'));
  assert.equal(typeof details.location?.line, 'number');
  assert.equal(typeof details.location?.column, 'number');

  // Double pause and invalid state errors.
  await assert.rejects(() => dbg.requestPause(), /already paused/);

  await Promise.all([
    dbg.resume(),
    onceEvent(dbg, 'pausedstatechanged'),
    clickPromise,
  ]);

  assert.equal(dbg.pausedDetails(), null);
  await assert.rejects(() => dbg.resume(), /not paused/);
  await assert.rejects(() => dbg.next(), /not paused/);
  await assert.rejects(() => dbg.runTo({ file: 'x' }), /not paused/);
});

test('pause call pauses when debugger is armed', async () => {
  const { dbg } = createFakeContext();
  await dbg.requestPause();

  const paused = onceEvent(dbg, 'pausedstatechanged');
  const pausePromise = dbg._runCall({ method: 'pause', title: 'Pause', isPauseCall: true, isPausable: true }, () => {});
  await paused;

  assert.equal(dbg.pausedDetails()?.title, 'Pause');
  await dbg.resume();
  await pausePromise;
  assert.equal(dbg.pausedDetails(), null);
});

test('next() steps over to the following action', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  await dbg.requestPause();
  const p1 = onceEvent(dbg, 'pausedstatechanged');
  const first = page.click('button');
  await p1;
  assert.equal(dbg.pausedDetails()?.title, "Click locator('button')");

  const p2 = onceEvent(dbg, 'pausedstatechanged');
  await dbg.next();
  await first;
  const second = page.content();
  await p2;
  assert.equal(dbg.pausedDetails()?.title, 'Get content');

  await dbg.resume();
  await second;
  assert.equal(dbg.pausedDetails(), null);
});

test('runTo skips other lines and pauses on target file and line', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  await dbg.requestPause();
  const p1 = onceEvent(dbg, 'pausedstatechanged');
  const first = page.click('div');
  await p1;

  const targetLoc = captureLocation();
  const targetLine = targetLoc.line + 6;
  await dbg.runTo({ file: 'debugger.test.js', line: targetLine });
  await first;
  await page.content(); // should NOT pause
  const p2 = onceEvent(dbg, 'pausedstatechanged');
  const second = page.click('div'); // line = targetLoc.line + 6 -> MUST pause
  await p2;

  assert.equal(dbg.pausedDetails()?.title, "Click locator('div')");
  assert.equal(dbg.pausedDetails()?.location?.line, targetLine);
  await dbg.resume();
  await second;
});

test('_enable streams api calls running -> success with location, actionPoint, logs', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  const calls = new Map();
  const statusHistory = new Map();
  dbg.on('apicallsupdated', updates => {
    for (const call of updates) {
      const prev = calls.get(call.id);
      calls.set(call.id, {
        title: call.title,
        status: call.status,
        location: call.location,
        actionPoint: call.actionPoint ?? prev?.actionPoint,
        logs: [...(prev?.logs ?? []), ...call.newLogEntries],
      });
      statusHistory.set(call.id, [...(statusHistory.get(call.id) ?? []), call.status]);
    }
  });

  await dbg._enable();
  await page.click('button');

  const entry = [...calls.entries()].find(([, c]) => c.title.includes('Click'));
  assert.ok(entry);
  const [id, call] = entry;
  assert.equal(call.status, 'success');
  assert.ok(call.location?.file?.includes('debugger.test.js'));
  assert.deepEqual(call.actionPoint, { x: 90, y: 80 });
  assert.ok(call.logs.length > 0);
  const history = statusHistory.get(id);
  assert.equal(history[0], 'running');
  assert.equal(history.at(-1), 'success');
});

test('_enable reports error status for failed calls', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  const calls = new Map();
  dbg.on('apicallsupdated', updates => {
    for (const call of updates) calls.set(call.id, call);
  });
  await dbg._enable();

  await assert.rejects(() => page.isChecked('button'), /Not a checkbox/);
  const call = [...calls.values()].find(c => c.title.includes('Is checked'));
  assert.ok(call);
  assert.equal(call.status, 'error');
  assert.match(call.error, /Not a checkbox/);
});

test('internal calls are excluded from streaming and do not trip pause', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  const streamed = [];
  dbg.on('apicallsupdated', updates => streamed.push(...updates));
  await dbg._enable();
  await dbg.requestPause();

  await page._wrapApiCall(() => page.click('button'), { internal: true });
  assert.equal(dbg.pausedDetails(), null);
  assert.equal(streamed.filter(c => c.title.includes('Click')).length, 0);

  const p = onceEvent(dbg, 'pausedstatechanged');
  const clickPromise = page.click('button');
  await p;
  assert.ok(dbg.pausedDetails()?.title.includes('Click'));

  await dbg.resume();
  await clickPromise;
  const clickIds = new Set(streamed.filter(c => c.title.includes('Click')).map(c => c.id));
  assert.equal(clickIds.size, 1);
});

test('actionPoint is exposed while paused inside an input action when enabled', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  const calls = new Map();
  dbg.on('apicallsupdated', updates => {
    for (const c of updates) {
      const prev = calls.get(c.id);
      calls.set(c.id, { ...c, actionPoint: c.actionPoint ?? prev?.actionPoint });
    }
  });
  await dbg._enable();
  await dbg.requestPause();

  const p = onceEvent(dbg, 'pausedstatechanged');
  const clickPromise = page.click('button');
  await p;

  const clickCall = [...calls.values()].find(c => c.title.includes('Click'));
  assert.equal(clickCall?.status, 'running');
  assert.deepEqual(clickCall?.actionPoint, { x: 90, y: 80 });

  await dbg.resume();
  await clickPromise;
});

test('late _enable replays ongoing paused calls immediately', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  await dbg.requestPause();
  const p = onceEvent(dbg, 'pausedstatechanged');
  const clickPromise = page.click('button');
  await p;

  const calls = [];
  dbg.on('apicallsupdated', updates => calls.push(...updates));
  await dbg._enable();

  const clickCall = calls.find(c => c.title.includes('Click'));
  assert.equal(clickCall?.status, 'running');
  assert.ok(clickCall?.location?.file?.includes('debugger.test.js'));

  await dbg.resume();
  await clickPromise;
});

test('inspector snapshot tracks call log history, newlines, and source files', async () => {
  const { ctx, dbg } = createFakeContext();
  const page = createFakePage(ctx);

  const events = [];
  const unsub = dbg._addInspectorListener(e => events.push(e.type));
  dbg._setUiActive(true);

  await dbg.requestPause();
  const p = onceEvent(dbg, 'pausedstatechanged');
  const pausePromise = dbg._runCall({ method: 'pause', title: 'Pause', isPauseCall: true, isPausable: true }, () => {});
  await p;

  await dbg.next();
  await pausePromise;

  const p2 = onceEvent(dbg, 'pausedstatechanged');
  const typePromise = page.keyboard.type('Hello\nworld');
  await p2;
  await dbg.resume();
  await typePromise;

  // Tracing calls are recorded, nested dblclick delegates without duplicating click.
  await ctx.tracing.start();
  await ctx.tracing.stop();
  await page.dblclick('button');

  const snap = dbg._snapshotState();
  assert.equal(snap.paused, false);
  assert.ok(snap.files.some(f => f.file.includes('debugger.test.js')));
  const titles = snap.calls.map(c => c.title);
  assert.ok(titles.includes('Pause'));
  assert.ok(titles.includes('Type "Hello\\nworld"'));
  assert.ok(titles.includes('Start tracing'));
  assert.ok(titles.includes('Stop tracing'));
  assert.equal(titles.filter(t => t.includes("Click locator('button')")).length, 0);
  assert.ok(titles.includes("Double click locator('button')"));
  assert.ok(events.includes('paused'));
  assert.ok(events.includes('resumed'));
  unsub();
});

test('timeout is not consumed while paused on an action', async () => {
  const { ctx, dbg } = createFakeContext();
  let startAt = 0;
  let elapsed = 0;
  const page = createFakePage(ctx, {
    click: async (_sel, opts) => {
      startAt = performance.now();
      await new Promise(r => setTimeout(r, 20));
      elapsed = performance.now() - startAt;
      assert.equal(opts.timeout, 100);
      assert.ok(elapsed < opts.timeout);
    },
  });

  await dbg.requestPause();
  const p = onceEvent(dbg, 'pausedstatechanged');
  const clickPromise = page.click('button', { timeout: 100 });
  await p;

  await new Promise(r => setTimeout(r, 150));
  await dbg.resume();
  await clickPromise;
});

test('helpers format titles, collapse newlines, and filter internal frames', () => {
  assert.equal(collapseNewlines('a\nb\r\nc'), 'a\\nb\\nc');
  assert.equal(formatCallTitle('keyboard.type', ['Hello\nworld']), 'Type "Hello\\nworld"');
  assert.equal(formatCallTitle('click', ['internal:role=button[name="Submit"i]']), "Click getByRole('button', { name: 'Submit' })");
  assert.equal(formatCallTitle('waitForEvent', ['console']), 'Wait for event "console"');
  assert.equal(matchesLocation({ file: '/tmp/debugger.spec.ts', line: 10, column: 2 }, { file: 'debugger.spec', line: 10 }), true);
  assert.equal(matchesLocation({ file: '/tmp/debugger.spec.ts', line: 11, column: 2 }, { file: 'debugger.spec', line: 10 }), false);

  const loc = parseStackLocation([
    'Error',
    '    at captureLocation (file:///repo/client/debugger.js:50:10)',
    '    at Page.click (file:///repo/client/index.js:120:5)',
    '    at myTest (file:///repo/tests/example.spec.ts:42:7)',
  ].join('\n'));
  assert.deepEqual(loc, { file: '/repo/tests/example.spec.ts', line: 42, column: 7 });

  const standalone = new Debugger(null);
  assert.equal(standalone.pausedDetails(), null);
});
