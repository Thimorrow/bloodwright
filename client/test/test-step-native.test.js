import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FixturePool, FixtureRunner, setFixtureSite, setFixtureContextRunner } from '../fixtures.js';
import { Locator } from '../locators.js';
import { runWithTestContext, getActiveTestContext, test as pwTest, _truncateStepParams, _instrumentPage, _instrumentRequest, _instrumentBrowser, _instrumentContext } from '../test.js';

function createStepRecorder() {
  const rootSteps = [];
  const info = {
    title: 'synthetic',
    titlePath: ['synthetic.spec.ts', 'synthetic'],
    errors: [],
    attachments: [],
    _steps: rootSteps,
    _captures: {},
    _phase: undefined,
    _reportError: error => ({ message: error?.message ?? String(error) }),
    _stepBoundary: () => {},
    _reportStep(category, title, parent = info._phase, location) {
      const record = { category, title, startTime: new Date(), steps: [] };
      if (location && location !== null && category !== 'fixture') record.location = location;
      const target = parent ? (parent.steps ??= []) : rootSteps;
      target.push(record);
      return {
        record,
        end(error) {
          if (record.duration !== undefined) return;
          record.duration = 0;
          if (error) record.error = info._reportError(error);
        },
      };
    },
  };
  return { info, rootSteps };
}

nodeTest('truncates long string step params to 200 chars plus ellipsis', () => {
  const long = 'x'.repeat(1000);
  const out = _truncateStepParams({ value: long, nested: { text: long }, arr: [long, 42] });
  assert.equal(out.value, 'x'.repeat(200) + '\u2026');
  assert.equal(out.nested.text, 'x'.repeat(200) + '\u2026');
  assert.equal(out.arr[0], 'x'.repeat(200) + '\u2026');
  assert.equal(out.arr[1], 42);
  assert.equal(_truncateStepParams(undefined), undefined);
});

nodeTest('reports custom fixture setup/teardown steps and honors box modes', async () => {
  setFixtureContextRunner(runWithTestContext, getActiveTestContext);
  const { info, rootSteps } = createStepRecorder();
  const defs = {
    normal: [async ({}, use) => {
      await pwTest.step('setup normal', () => {});
      await use(1);
      await pwTest.step('teardown normal', () => {});
    }, { box: false }],
    boxed: [async ({}, use) => {
      await pwTest.step('hidden setup', () => {});
      await use(2);
      await pwTest.step('hidden teardown', () => {});
    }, { box: true }],
    selfBoxed: [async ({}, use) => {
      await pwTest.step('self setup', () => {});
      await use(3);
      await pwTest.step('self teardown', () => {});
    }, { box: 'self' }],
  };
  setFixtureSite(defs, { file: '/tmp/a.test.ts', line: 4, column: 1 });
  const pool = FixturePool.createBase().extend(defs);
  const runner = new FixtureRunner();

  await runWithTestContext({ info, steps: [] }, async () => {
    const before = info._reportStep('hook', 'Before Hooks', undefined, null);
    info._phase = before.record;
    const args = await runner.resolveFor(pool, ['normal', 'boxed', 'selfBoxed'], { info });
    assert.deepEqual(args, { normal: 1, boxed: 2, selfBoxed: 3 });
    before.end();
    info._phase = undefined;
    const after = info._reportStep('hook', 'After Hooks', undefined, null);
    info._phase = after.record;
    await runner.teardownScope('test', info);
    after.end();
    info._phase = undefined;
  });

  const beforeChildren = rootSteps[0].steps.map(s => [s.category, s.title, s.location?.line, (s.steps ?? []).map(c => c.title)]);
  assert.deepEqual(beforeChildren, [
    ['fixture', 'Fixture "normal"', 4, ['setup normal']],
    [undefined, 'self setup', 67, []],
  ]);
  const afterChildren = rootSteps[1].steps.map(s => [s.category, s.title, s.location?.line, (s.steps ?? []).map(c => c.title)]);
  assert.deepEqual(afterChildren, [
    [undefined, 'self teardown', 69, []],
    ['fixture', 'Fixture "normal"', 4, ['teardown normal']],
  ]);
});

nodeTest('instruments page, locator, keyboard, mouse, tracing, route, waitForResponse, and request steps', async () => {
  const { info, rootSteps } = createStepRecorder();
  const fakeReq = {
    async get(url) { return { url }; },
  };
  let savedRouteHandler;
  let savedPredicate;
  const fakePage = {
    context: () => fakeContext,
    request: fakeReq,
    keyboard: { async type(text) { return text; } },
    mouse: { async move(x, y) {}, async wheel(dx, dy) {} },
    async setContent(html) {},
    async content() { return '<div>Go</div>'; },
    async click(sel, opts) {},
    async fill(sel, val, opts) {},
    async press(sel, key, opts) {},
    async selectOption(sel, vals, opts) { return ['b']; },
    async dispatchEvent(sel, type, init, opts) {},
    async dragAndDrop(src, dst, opts) {},
    async setViewportSize(size) {},
    async evaluate(fn, arg) { return 1; },
    async count(sel) { return 1; },
    async _locatorEvaluate(sel, fn, arg, opts) { return 'ok'; },
    async waitForSelector(sel, opts) {},
    async _selectorVisible() { return true; },
    async $() { return { isVisible: async () => true, dispose: async () => {} }; },
    async $$(sel) { return [{ isVisible: async () => true, dispose: async () => {} }]; },
    async waitForNavigation(opts) {},
    async waitForTimeout(ms) {},
    async waitForResponse(pred, opts) {
      savedPredicate = pred;
      await pred({ url: () => 'http://127.0.0.1:1234/simple.json' });
      return { text: async () => '{}' };
    },
    async route(url, handler) {
      savedRouteHandler = handler;
      await handler({
        request: () => ({ url: () => 'http://127.0.0.1:1234/empty.html', method: () => 'GET' }),
        fetch: async () => ({ url: () => 'http://127.0.0.1:1234/empty.html' }),
      });
    },
    async close() {},
  };
  const fakeContext = {
    tracing: {
      async group(name) {},
      async groupEnd() {},
    },
  };
  _instrumentContext(fakeContext, info);
  _instrumentPage(fakePage, info, { ownsContext: false });

  await runWithTestContext({ info, steps: [] }, async () => {
    await fakePage.setContent('<input id=i>');
    const input = new Locator({ page: () => fakePage, _prefix: '' }, '#i', "locator('#i')");
    const btn = new Locator({ page: () => fakePage, _prefix: '' }, 'button', "getByRole('button')");
    const sel = new Locator({ page: () => fakePage, _prefix: '' }, 'select', "locator('select')");
    await input.fill('x'.repeat(250));
    await input.clear();
    await input.press('Enter');
    await fakePage.keyboard.type('typed');
    await btn.click({ button: 'right', clickCount: 2, modifiers: ['Shift'], position: { x: 3, y: 4 } });
    await fakePage.mouse.move(10, 20);
    await fakePage.mouse.wheel(0, 100);
    await sel.selectOption('b');
    await fakePage.dispatchEvent('#i', 'focus');
    await input.waitFor({ state: 'visible' });
    await fakePage.setViewportSize({ width: 800, height: 600 });
    await fakePage.dragAndDrop('#i', 'select');
    await fakePage.evaluate(() => 1);
    await fakePage.request.get('http://127.0.0.1:1234/empty.html');
    await pwTest.step('outer', async () => {
      await fakeContext.tracing.group('g1');
      await fakePage.content();
      await fakeContext.tracing.groupEnd();
      await fakePage.waitForResponse(async () => { await fakePage.content(); return true; });
      await fakePage.route('**/empty.html', async route => { await route.fetch(); });
    });
  });

  const flat = rootSteps.map(s => [s.title, s.subtitle, s.params]);
  assert.equal(flat[0][0], 'Set content');
  assert.equal(flat[1][0], 'Fill "' + 'x'.repeat(200) + '\u2026"');
  assert.equal(flat[1][1], "locator('#i')");
  assert.equal(flat[1][2].value, 'x'.repeat(200) + '\u2026');
  assert.equal(flat[2][0], 'Clear');
  assert.equal(flat[2][1], "locator('#i')");
  assert.equal(flat[3][0], 'Press "Enter"');
  assert.deepEqual(flat[3][2], { locator: "locator('#i')", key: 'Enter' });
  assert.equal(flat[4][0], 'Type "typed"');
  assert.deepEqual(flat[4][2], { text: 'typed' });
  assert.equal(flat[5][0], 'Click');
  assert.equal(flat[5][1], "getByRole('button')");
  assert.deepEqual(flat[5][2], { locator: "getByRole('button')", button: 'right', clickCount: 2, modifiers: ['Shift'], position: { x: 3, y: 4 } });
  assert.deepEqual(flat[6], ['Mouse move', undefined, { x: 10, y: 20 }]);
  assert.deepEqual(flat[7], ['Mouse wheel', undefined, { deltaX: 0, deltaY: 100 }]);
  assert.deepEqual(flat[8], ['Select option', "locator('select')", { locator: "locator('select')", options: [{ valueOrLabel: 'b' }] }]);
  assert.deepEqual(flat[9], ['Dispatch "focus"', "locator('#i')", { locator: "locator('#i')", type: 'focus' }]);
  assert.deepEqual(flat[10], ['Wait for selector', "locator('#i')", { locator: "locator('#i')", state: 'visible' }]);
  assert.deepEqual(flat[11], ['Set viewport size', undefined, { width: 800, height: 600 }]);
  assert.deepEqual(flat[12], ['Drag and drop', undefined, { source: "locator('#i')", target: "locator('select')" }]);
  assert.deepEqual(flat[13], ['Evaluate', undefined, undefined]);
  assert.equal(flat[14][0], 'GET');
  assert.equal(flat[14][1], '127.0.0.1:1234/empty.html');
  const outer = rootSteps[15];
  assert.equal(outer.title, 'outer');
  assert.equal(outer.steps[0].title, 'Trace "g1"');
  assert.equal(outer.steps[0].steps[0].title, 'Get content');
  assert.equal(outer.steps[1].title, 'Wait for event "response"');
  assert.equal(outer.steps[2].title, 'Get content');
  assert.equal(outer.steps[3].title, 'GET');
  assert.equal(outer.steps[3].subtitle, '127.0.0.1:1234/empty.html');
  assert.ok(savedRouteHandler && savedPredicate);
});

nodeTest('browser.newPage marks owned context so page.close emits Close context', async () => {
  const { info, rootSteps } = createStepRecorder();
  const fakePage = { async close() {} };
  const fakeBrowser = { async newPage() { return fakePage; } };
  _instrumentBrowser(fakeBrowser, info);
  await runWithTestContext({ info, steps: [] }, async () => {
    const p = await fakeBrowser.newPage();
    await p.close();
  });
  assert.deepEqual(rootSteps.map(s => s.title), ['Create page', 'Close context']);
});

nodeTest('step timeout reports interrupted pending action error', async () => {
  const { info } = createStepRecorder();
  const fakePage = {
    async waitForTimeout() { return new Promise(() => {}); },
  };
  _instrumentPage(fakePage, info);
  await runWithTestContext({ info, steps: [] }, async () => {
    await assert.rejects(
      () => pwTest.step('my step', async () => { await fakePage.waitForTimeout(100000); }, { timeout: 50 }),
      error => error.name === 'TimeoutError' && error.message.includes('Step timeout of 50ms exceeded.'),
    );
  });
  assert.ok(info._interruptedStepErrors?.some(e => (e.message ?? String(e)).includes('page.waitForTimeout: Test ended.')));
});

nodeTest('locator.filter({ visible: true }) formats display string with .visible()', () => {
  const loc = new Locator({ page: () => ({}), _prefix: '' }, 'div', "locator('div')");
  assert.equal(loc.filter({ visible: true }).toString(), "locator('div').visible()");
  assert.equal(loc.visible().toString(), "locator('div').visible()");
});

nodeTest('step.titlePath includes enclosing expect step from tracker', async () => {
  const tracker = [];
  const info = {
    title: 'test',
    titlePath: ['a.test.ts', 'test'],
    errors: [],
    _steps: [],
    _stepTracker: tracker,
    _reportStep(category, title, parent) {
      const record = { category, title, steps: [] };
      const target = parent ? (parent.steps ??= []) : tracker;
      target.push(record);
      return { record, end() {} };
    },
  };
  let seen;
  await runWithTestContext({ info, steps: [] }, async () => {
    await pwTest.step('outer', async () => {
      const exp = info._reportStep('expect', 'Expect "toHaveTitlePath"', getActiveTestContext().activeStep);
      await runWithTestContext({ ...getActiveTestContext(), activeStep: exp.record }, async () => {
        await pwTest.step('inner', async step => { seen = step.titlePath; });
      });
    });
  });
  assert.deepEqual(seen, ['a.test.ts', 'test', 'outer', 'Expect "toHaveTitlePath"', 'inner']);
});

nodeTest('unboxed step appends caller frame to thrown error stack', async () => {
  const { info } = createStepRecorder();
  async function innerFunction() {
    await pwTest.step('inner step', async () => {
      const err = new Error('boom');
      err.stack = 'Error: boom\n    at <anonymous> (/tmp/a.test.ts:6:1)';
      throw err;
    });
  }
  async function outerFunction() {
    await pwTest.step('outer step', () => innerFunction());
  }
  let caught;
  await runWithTestContext({ info, steps: [] }, async () => {
    try { await outerFunction(); } catch (e) { caught = e; }
  });
  assert.match(caught.stack, /at innerFunction/);
  assert.match(caught.stack, /at outerFunction/);
});

nodeTest('spec-host rejects one test file importing another during inline project-list', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blood-import-test-')));
  try {
    const a = join(dir, 'a.test.ts');
    const b = join(dir, 'b.test.ts');
    const projFile = join(dir, 'project.json');
    const eventsFile = join(dir, 'events.jsonl');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tmp' }));
    writeFileSync(eventsFile, '');
    writeFileSync(a, "import { test, expect } from '@playwright/test';\nimport { foo } from './b.test';\ntest('pass1', () => { expect(foo).toBe('foo'); });\n");
    writeFileSync(b, "import { test } from '@playwright/test';\nexport const foo = 'foo';\ntest('pass2', () => {});\n");
    writeFileSync(projFile, JSON.stringify({
      dir, testDir: dir, cwd: dir, index: 0, name: '', id: '', events: eventsFile,
      files: [a, b], timeout: 30000, retries: [], tags: [], use: {}, expect: {},
      configDir: dir, snapshotDir: dir, ignoreSnapshots: false, updateSnapshots: 'default',
      outputDir: join(dir, 'out'),
    }));
    const specHost = fileURLToPath(new URL('../spec-host.mjs', import.meta.url));
    const out = execFileSync(process.execPath, [specHost, a, 'project-list', '', 'chromium', '0', b], {
      env: { ...process.env, BLOOD_INLINE_PROJECT: projFile },
      encoding: 'utf8',
    });
    const parsed = JSON.parse(out);
    assert.match(parsed[0].error, /test file "a\.test\.ts" should not import test file "b\.test\.ts"/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
