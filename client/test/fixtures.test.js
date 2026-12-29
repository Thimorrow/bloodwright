import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FixturePool, FixtureRunner, parseFixtureDependencies } from '../fixtures.js';

const specHostPath = fileURLToPath(new URL('../spec-host.mjs', import.meta.url));
const mockDriverPath = fileURLToPath(new URL('../fixtures/driver.js', import.meta.url));

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-fixtures-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeSpec(dir, name, content) {
  const file = join(dir, name);
  writeFileSync(file, content, 'utf8');
  return file;
}

function runHost(specFile, action, { title = '', engine = 'chromium', retry = '0', env = {} } = {}) {
  return spawnSync(process.execPath, [specHostPath, specFile, action, title, engine, retry], {
    encoding: 'utf8',
    env: {
      ...process.env,
      BLOOD_DRIVER: mockDriverPath,
      CHROMIUM: 'mock-chromium',
      FIREFOX: 'mock-firefox',
      WEBKIT: 'mock-webkit',
      ...env,
    },
    timeout: 15000,
  });
}

function runServe(specFile, requests, { engine = 'chromium', cwd, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [specHostPath, specFile, 'serve', '', engine, '0'], {
      cwd,
      env: {
        ...process.env,
        BLOOD_DRIVER: mockDriverPath,
        CHROMIUM: 'mock-chromium',
        FIREFOX: 'mock-firefox',
        WEBKIT: 'mock-webkit',
        ...env,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      const lines = stdout.trim() ? stdout.trim().split('\n').map(line => JSON.parse(line)) : [];
      resolve({ code, signal, lines, stderr, rawStdout: stdout });
    });
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
    child.stdin.end();
  });
}

test('parseFixtureDependencies parses destructured patterns, aliases, defaults and comments', () => {
  assert.deepEqual(parseFixtureDependencies(() => {}), []);
  assert.deepEqual(parseFixtureDependencies(async ({}, use) => { await use(1); }), []);
  assert.deepEqual(parseFixtureDependencies(async ({ page, context }, use) => {}), ['page', 'context']);
  assert.deepEqual(
    parseFixtureDependencies(async ({
      /* comment */ page: p,
      // line comment
      a = { k: 1, m: [2, 3] },
      b = 'x,y',
      'my-fix': mf,
      server: { PREFIX },
    } = {}, use) => {}),
    ['page', 'a', 'b', 'my-fix', 'server'],
  );
  assert.deepEqual(parseFixtureDependencies(function named({ x, y }) { return x + y; }), ['x', 'y']);
  assert.deepEqual(parseFixtureDependencies(async (_, info) => info, { allowPlaceholder: true }), []);
  assert.throws(() => parseFixtureDependencies(async (fixtures, use) => {}), /destructuring pattern/);
  assert.throws(() => parseFixtureDependencies(async ({ ...rest }, use) => {}), /Rest property/);
  assert.throws(() => parseFixtureDependencies(x => x), /destructuring pattern/);
});

test('FixturePool dependency ordering, diamond reuse, overrides (super), and reverse teardown', async () => {
  const events = [];
  const base = FixturePool.createBase({
    baseOpt: { isOption: true, value: 'v0', scope: 'test' },
  });
  const extended = base
    .extend({
      a: async ({ baseOpt }, use) => {
        events.push(`setup:a:${baseOpt}`);
        await use(`A(${baseOpt})`);
        events.push('teardown:a');
      },
      b: async ({ a }, use) => {
        events.push('setup:b');
        await use(`B(${a})`);
        events.push('teardown:b');
      },
      c: async ({ a }, use) => {
        events.push('setup:c');
        await use(`C(${a})`);
        events.push('teardown:c');
      },
      d: async ({ b, c }, use) => {
        events.push('setup:d');
        await use(`${b}+${c}`);
        events.push('teardown:d');
      },
    })
    .extend({
      d: async ({ d }, use) => {
        events.push('setup:d-override');
        await use(`[${d}]`);
        events.push('teardown:d-override');
      },
    });

  // Base pool must remain unmutated.
  assert.equal(base.has('a'), false);

  const runner = new FixtureRunner();
  const args = await runner.resolveFor(extended, ['d'], { scope: 'test' });
  assert.equal(args.d, '[B(A(v0))+C(A(v0))]');
  const teardownErrors = await runner.teardownScope('test');
  assert.deepEqual(teardownErrors, []);
  assert.deepEqual(events, [
    'setup:a:v0',
    'setup:b',
    'setup:c',
    'setup:d',
    'setup:d-override',
    'teardown:d-override',
    'teardown:d',
    'teardown:c',
    'teardown:b',
    'teardown:a',
  ]);
});

test('FixturePool finds a context behind other fixtures, but not behind the page', () => {
  const pool = FixturePool.createBase({
    context: { fn: async ({}, use) => use() },
    page: { fn: async ({ context }, use) => use(context) },
  }).extend({
    setup: async ({ context }, use) => use(context),
    helper: async ({ setup }, use) => use(setup),
    model: async ({ page }, use) => use(page),
  }).extend({ helper: async ({ helper }, use) => use(helper) });
  assert.equal(pool.reaches(['helper', 'page'], 'context', 'page'), true);
  assert.equal(pool.reaches(['context'], 'context', 'page'), true);
  assert.equal(pool.reaches(['model', 'page'], 'context', 'page'), false);
});

test('FixturePool detects cycles, missing super, scope mismatches, and worker->test deps', async () => {
  const pool = FixturePool.createBase().extend({
    a: async ({ b }, use) => use(b),
    b: async ({ a }, use) => use(a),
    t: async ({}, use) => use('test'),
    w: [async ({ t }, use) => use(t), { scope: 'worker' }],
  });
  const runner = new FixtureRunner();
  await assert.rejects(runner.resolveFor(pool, ['a']), /Fixture cycle detected: a -> b -> a/);
  await assert.rejects(runner.resolveFor(pool, ['w']), /Worker fixture "w" cannot depend on test fixture "t"/);
  assert.throws(
    () => FixturePool.createBase().extend({ self: async ({ self }, use) => use(self) }),
    /no previous definition to override/,
  );
  const wPool = FixturePool.createBase().extend({ w: [async ({}, use) => use(1), { scope: 'worker' }] });
  assert.throws(
    () => wPool.extend({ w: async ({ w }, use) => use(w + 1) }),
    /already been registered as a worker fixture/,
  );
});

test('discovery (list) has zero side effects and respects .only', t => {
  const dir = withTempDir(t);
  const marker = join(dir, 'side-effect.txt');
  const spec = writeSpec(dir, 'discovery.spec.mjs', `
    import { writeFileSync } from 'node:fs';
    import { test } from '@playwright/test';
    const myTest = test.extend({
      autoFix: [async ({}, use) => {
        writeFileSync(${JSON.stringify(marker)}, 'ran');
        await use('x');
      }, { auto: true }],
    });
    myTest.beforeAll(() => { writeFileSync(${JSON.stringify(marker)}, 'beforeAll'); });
    myTest.beforeEach(() => { writeFileSync(${JSON.stringify(marker)}, 'beforeEach'); });
    myTest('normal', () => { writeFileSync(${JSON.stringify(marker)}, 'body'); });
    myTest.describe('group', () => {
      myTest.skip('skipped in group', () => { writeFileSync(${JSON.stringify(marker)}, 'skip'); });
      myTest.fixme('fixme todo');
      myTest.fail('expected fail', () => { throw new Error('boom'); });
    });
    console.log('noisy registration log');
  `);
  const listRes = runHost(spec, 'list');
  assert.equal(listRes.status, 0, listRes.stderr);
  assert.deepEqual(JSON.parse(listRes.stdout), [
    'normal',
    'group › skipped in group',
    'group › fixme todo',
    'group › expected fail',
  ]);
  assert.throws(() => readFileSync(marker), /ENOENT/);

  const onlySpec = writeSpec(dir, 'only.spec.mjs', `
    import { test } from '@playwright/test';
    test('ignored', () => {});
    test.describe.only('focused', () => {
      test('a', () => {});
      test.skip('b', () => {});
    });
    test.only('single', () => {});
  `);
  const onlyRes = runHost(onlySpec, 'list');
  assert.equal(onlyRes.status, 0, onlyRes.stderr);
  assert.deepEqual(JSON.parse(onlyRes.stdout), ['focused › a', 'focused › b', 'single']);
});

test('run exit codes: 0 pass, 77 skip/fixme, 78 expected fail, 79 unexpected pass, 1 failure (retaining logs)', t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'outcomes.spec.mjs', `
    import { test, expect } from '@playwright/test';
    test('pass', () => { console.log('pass-log'); });
    test.skip('declared skip', () => { console.log('must-not-run'); });
    test.fixme('declared fixme', () => { console.log('must-not-run'); });
    test('runtime skip', () => {
      console.log('before-skip');
      test.skip(true, 'not applicable');
      console.log('after-skip');
    });
    test('runtime fixme', () => {
      console.log('before-fixme');
      test.fixme(true, 'known issue');
    });
    test.fail('declared expected fail', () => {
      console.log('expected-fail-log');
      expect(1).toBe(2);
    });
    test('runtime expected fail', () => {
      test.fail(true, 'bug #1');
      throw new Error('known boom');
    });
    test.fail('unexpected pass', () => {
      console.log('unexpected-pass-log');
    });
    test('soft fail', () => {
      expect.soft(1).toBe(2);
      expect.soft('a').toBe('b');
      console.log('after-soft');
    });
    test.fail('soft expected fail', () => {
      expect.soft(1).toBe(2);
      console.log('after-soft-expected');
    });
    test.describe('conditional', () => {
      test.skip(({ browserName }) => browserName === 'firefox', 'no firefox');
      test('by browser', ({ browserName }) => { console.log('ran-' + browserName); });
    });
    test('hard fail', () => {
      console.error('err-log');
      throw new Error('hard failure');
    });
  `);

  const check = (title, expectedCode, opts = {}) => {
    const res = runHost(spec, 'run', { title, ...opts });
    assert.equal(res.status, expectedCode, `title=${title}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    return res;
  };

  assert.match(check('pass', 0).stdout, /pass-log/);
  assert.doesNotMatch(check('declared skip', 77).stdout, /must-not-run/);
  assert.doesNotMatch(check('declared fixme', 77).stdout, /must-not-run/);
  const rSkip = check('runtime skip', 77);
  assert.match(rSkip.stdout, /before-skip/);
  assert.doesNotMatch(rSkip.stdout, /after-skip/);
  assert.match(check('runtime fixme', 77).stdout, /before-fixme/);

  const expFail = check('declared expected fail', 78);
  assert.match(expFail.stdout, /expected-fail-log/);
  assert.match(expFail.stderr, /expect\(received\)/);

  assert.match(check('runtime expected fail', 78).stderr, /known boom/);

  const unexpPass = check('unexpected pass', 79);
  assert.match(unexpPass.stdout, /unexpected-pass-log/);
  assert.match(unexpPass.stderr, /Expected test .* to fail, but it passed/);

  const softFail = check('soft fail', 1);
  assert.match(softFail.stdout, /after-soft/);
  assert.equal(softFail.stderr.match(/expect\(received\)/g).length, 2);

  const softExp = check('soft expected fail', 78);
  assert.match(softExp.stdout, /after-soft-expected/);
  assert.match(softExp.stderr, /expect\(received\)/);

  const ffSkip = check('conditional › by browser', 77, { engine: 'firefox' });
  assert.doesNotMatch(ffSkip.stdout, /ran-firefox/);
  const crPass = check('conditional › by browser', 0, { engine: 'chromium' });
  assert.match(crPass.stdout, /ran-chromium/);

  const hard = check('hard fail', 1);
  assert.match(hard.stderr, /err-log/);
  assert.match(hard.stderr, /hard failure/);
});

test('genuine setup and teardown failures can never be hidden by skip or fail', t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'no-hide.spec.mjs', `
    import { test } from '@playwright/test';

    const brokenSetup = test.extend({
      bad: async ({}, use) => { throw new Error('fixture setup boom'); },
    });
    brokenSetup.fail('fail cannot hide fixture setup error', async ({ bad }) => {
      throw new Error('never reached');
    });

    const brokenTeardown = test.extend({
      bad: async ({}, use) => {
        await use('ok');
        throw new Error('fixture teardown boom');
      },
    });
    brokenTeardown.fail('fail cannot hide fixture teardown error', async ({ bad }) => {
      throw new Error('expected body error');
    });
    brokenTeardown('skip cannot hide fixture teardown error', async ({ bad }) => {
      test.skip(true, 'try to skip');
    });

    test.describe('beforeEach fails', () => {
      test.beforeEach(() => { throw new Error('beforeEach boom'); });
      test.fail('fail cannot hide beforeEach error', () => { throw new Error('never'); });
    });

    test.describe('afterEach fails', () => {
      test.afterEach(() => { throw new Error('afterEach boom'); });
      test.fail('fail cannot hide afterEach error', () => { throw new Error('expected body error'); });
      test('skip cannot hide afterEach error', () => { test.skip(true, 'try to skip'); });
    });

    test.describe('afterAll fails', () => {
      test.afterAll(() => { throw new Error('afterAll boom'); });
      test.fail('fail cannot hide afterAll error', () => { throw new Error('expected body error'); });
    });
  `);

  for (const [title, expected] of [
    ['fail cannot hide fixture setup error', /fixture setup boom/],
    ['fail cannot hide fixture teardown error', /fixture teardown boom/],
    ['skip cannot hide fixture teardown error', /fixture teardown boom/],
    ['beforeEach fails › fail cannot hide beforeEach error', /beforeEach boom/],
    ['afterEach fails › fail cannot hide afterEach error', /afterEach boom/],
    ['afterEach fails › skip cannot hide afterEach error', /afterEach boom/],
    ['afterAll fails › fail cannot hide afterAll error', /afterAll boom/],
  ]) {
    const res = runHost(spec, 'run', { title });
    assert.equal(res.status, 1, `expected exit 1 for ${title}, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, expected);
  }
});

test('serve mode preserves protocol, worker fixtures, scope hooks, isolated contexts and serial skips', async t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'serve.spec.mjs', `
    import { test, expect } from '@playwright/test';
    const log = [];
    const fx = test.extend({
      opt: ['default', { option: true, scope: 'worker' }],
      workerCounter: [async ({ opt }, use) => {
        const state = { opt, count: 0, id: Math.random() };
        log.push('w:setup:' + opt);
        await use(state);
        log.push('w:teardown:' + opt);
      }, { scope: 'worker' }],
      item: async ({ workerCounter }, use) => {
        workerCounter.count++;
        log.push('t:setup:' + workerCounter.count);
        await use(workerCounter.count);
        log.push('t:teardown:' + workerCounter.count);
      },
    });

    fx.describe('group A', { tag: '@smoke', annotation: { type: 'owner', description: 'core' } }, () => {
      fx.beforeAll(() => { log.push('A:beforeAll'); });
      fx.afterAll(() => { log.push('A:afterAll'); });
      fx.beforeEach(() => { log.push('A:beforeEach'); });
      fx.afterEach(() => { log.push('A:afterEach'); });
      fx('first', { tag: '@fast', annotation: { type: 'id', description: '1' } }, async ({ item, workerCounter, page }, info) => {
        expect(item).toBe(1);
        expect(workerCounter.opt).toBe('default');
        expect(info.tags).toEqual(['@smoke', '@fast']);
        expect(info.annotations).toEqual([
          { type: 'owner', description: 'core' },
          { type: 'id', description: '1' },
        ]);
        expect(await page.title()).toBe('mock-chromium');
        info.annotations.push({ type: 'ephemeral' });
        console.log('log:' + log.join(','));
      });
      fx.skip('middle skip', () => { throw new Error('nope'); });
      fx.fail('middle expected fail', () => { throw new Error('expected'); });
      fx('second', async ({ item, workerCounter, page }, info) => {
        expect(item).toBe(2);
        expect(workerCounter.opt).toBe('default');
        expect(info.annotations).toEqual([{ type: 'owner', description: 'core' }]);
        expect(await page.context().pages().length).toBe(1);
        console.log('log:' + log.join(','));
      });
    });

    fx.describe('group B', () => {
      fx.use({ opt: 'override-b' });
      fx('with override', ({ workerCounter }) => {
        expect(workerCounter.opt).toBe('override-b');
        expect(workerCounter.count).toBe(0);
        console.log('log:' + log.join(','));
      });
    });

    fx.describe.serial('serial group', () => {
      fx('s1', () => { throw new Error('serial fail'); });
      fx('s2', () => { console.log('should-not-run'); });
    });
  `);

  const res = await runServe(spec, [
    { title: 'group A › first', retry: 0 },
    { title: 'group A › middle skip', retry: 0 },
    { title: 'group A › middle expected fail', retry: 0 },
    { title: 'group A › second', retry: 0 },
    { title: 'group B › with override', retry: 0 },
  ]);
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.lines.length, 5);

  const [r1, rSkip, rExpFail, r2, rB] = res.lines;
  assert.equal(r1.ok, true);
  assert.equal('status' in r1, false);
  assert.match(r1.stdout, /A:beforeAll,A:beforeEach,w:setup:default,t:setup:1/);

  assert.equal(rSkip.ok, true);
  assert.equal(rSkip.status, 'skipped');

  assert.equal(rExpFail.ok, true);
  assert.equal(rExpFail.status, 'expectedFailure');
  assert.match(rExpFail.stderr, /expected/);

  assert.equal(r2.ok, true);
  assert.equal('status' in r2, false);
  assert.match(r2.stdout, /A:afterEach,t:teardown:1,A:beforeEach,A:afterEach,A:beforeEach,t:setup:2/);

  assert.equal(rB.ok, true);
  assert.match(rB.stdout, /A:afterAll,w:teardown:default,w:setup:override-b/);

  // Auto fixtures (worker and test) run eagerly before beforeAll / beforeEach.
  const autoSpec = writeSpec(dir, 'auto-fixtures.spec.mjs', `
    import { test } from '@playwright/test';
    const order = [];
    const fx = test.extend({
      wAuto: [async ({}, use) => {
        order.push('wAuto:setup');
        await use('w');
        order.push('wAuto:teardown');
      }, { scope: 'worker', auto: true }],
      tAuto: [async ({}, use) => {
        order.push('tAuto:setup');
        await use('t');
        order.push('tAuto:teardown');
      }, { auto: true }],
    });
    fx.beforeAll(() => order.push('beforeAll'));
    fx.beforeEach(() => order.push('beforeEach'));
    fx.afterEach(() => order.push('afterEach'));
    fx.afterAll(() => {
      order.push('afterAll');
      console.log('AUTO=' + order.join(','));
    });
    fx('body', () => order.push('body'));
  `);
  const autoRun = runHost(autoSpec, 'run', { title: 'body' });
  assert.equal(autoRun.status, 0, autoRun.stderr);
  assert.equal(
    autoRun.stdout.trim(),
    'AUTO=wAuto:setup,beforeAll,tAuto:setup,beforeEach,body,afterEach,tAuto:teardown,afterAll',
  );

  // Serial describe skips subsequent tests after a failure inside the same serve worker.
  const serialRes = await runServe(spec, [
    { title: 'serial group › s1', retry: 0 },
  ]);
  assert.equal(serialRes.lines[0].ok, false);
  assert.match(serialRes.lines[0].stderr, /serial fail/);

  // Test unexpectedPass breaks serve worker with ok:false, status:'unexpectedPass'
  const unexpSpec = writeSpec(dir, 'serve-unexp.spec.mjs', `
    import { test } from '@playwright/test';
    test.fail('oops pass', () => { console.log('passed-log'); });
    test('should not run', () => { console.log('after'); });
  `);
  const unexpRes = await runServe(unexpSpec, [
    { title: 'oops pass', retry: 0 },
    { title: 'should not run', retry: 0 },
  ]);
  assert.equal(unexpRes.lines.length, 1);
  assert.equal(unexpRes.lines[0].ok, false);
  assert.equal(unexpRes.lines[0].status, 'unexpectedPass');
  assert.match(unexpRes.lines[0].stdout, /passed-log/);

  // Test afterAll error at worker shutdown yields non-zero exit code.
  const shutdownFailSpec = writeSpec(dir, 'serve-teardown.spec.mjs', `
    import { test } from '@playwright/test';
    test.afterAll(() => { throw new Error('shutdown afterAll boom'); });
    test('ok test', () => {});
  `);
  const sdRes = await runServe(shutdownFailSpec, [{ title: 'ok test', retry: 0 }]);
  assert.equal(sdRes.lines[0].ok, true);
  assert.equal(sdRes.code, 1);
  assert.match(sdRes.stderr, /shutdown afterAll boom/);
});

test('test.step, nested steps, step.skip, test.info, test.slow, describe.configure, and BLOOD_UPSTREAM_URL', t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'steps-meta.spec.mjs', `
    import { test, expect } from '@playwright/test';
    test.describe('meta', () => {
      test.describe.configure({ mode: 'parallel', retries: 2, timeout: 5000 });
      test('steps and info', async ({
        isAndroid,
        isElectron,
        isMac,
        isLinux,
        isWindows,
        platform,
        browserName,
        headless,
        server,
      }, info) => {
        expect(isAndroid).toBe(false);
        expect(isElectron).toBe(false);
        expect(platform).toBe(process.platform);
        expect(isMac).toBe(process.platform === 'darwin');
        expect(isLinux).toBe(process.platform === 'linux');
        expect(isWindows).toBe(process.platform === 'win32');
        expect(browserName).toBe('chromium');
        expect(headless).toBe(true);
        expect(server).toEqual({
          PREFIX: 'http://127.0.0.1:4321',
          EMPTY_PAGE: 'http://127.0.0.1:4321/empty.html',
          CROSS_PROCESS_PREFIX: 'http://localhost:4321',
        });

        expect(test.info()).toBe(info);
        expect(info.timeout).toBe(5000);
        test.slow(true, 'heavy');
        expect(info.timeout).toBe(15000);
        expect(info.annotations).toEqual([{ type: 'slow', description: 'heavy' }]);

        const val = await test.step('outer', async (s) => {
          expect(s.titlePath).toEqual(['meta', 'steps and info', 'outer']);
          const inner = await test.step('inner', async () => 42);
          await test.step('skipped step', async (innerStep) => {
            innerStep.skip(true, 'skip this step');
            throw new Error('must not reach');
          });
          await test.step.skip('declared skip step', async () => {
            throw new Error('must not reach');
          });
          return inner + 1;
        });
        expect(val).toBe(43);

        info.attach('note', { contentType: 'text/plain', body: Buffer.from('hi') });
        expect(info.attachments.length).toBe(1);
      });
    });

    test.describe('legacy placeholder', () => {
      test('underscore arg', async (_, info) => {
        expect(info.retry).toBe(1);
      });
    });
  `);

  const res = runHost(spec, 'run', {
    title: 'meta › steps and info',
    env: { BLOOD_UPSTREAM_URL: 'http://127.0.0.1:4321' },
  });
  assert.equal(res.status, 0, res.stderr);

  const legacy = runHost(spec, 'run', {
    title: 'legacy placeholder › underscore arg',
    retry: '1',
    env: { BLOOD_UPSTREAM_URL: 'http://127.0.0.1:4321/' },
  });
  assert.equal(legacy.status, 0, legacy.stderr);
});

test('nested describe hooks execute outer-to-inner for before and inner-to-outer (FIFO) for after', t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'hooks-order.spec.mjs', `
    import { test, expect } from '@playwright/test';
    const events = [];
    test.beforeAll(() => events.push('root:beforeAll'));
    test.afterAll(() => {
      events.push('root:afterAll');
      console.log('ORDER=' + events.join(','));
    });
    test.beforeEach(() => events.push('root:beforeEach'));
    test.afterEach(() => events.push('root:afterEach'));
    test.describe('outer', () => {
      test.beforeAll(() => events.push('outer:beforeAll'));
      test.afterAll(() => events.push('outer:afterAll'));
      test.beforeEach(() => events.push('outer:beforeEach'));
      test.afterEach(() => events.push('outer:afterEach:1'));
      test.afterEach(() => events.push('outer:afterEach:2'));
      test.describe('inner', () => {
        test.beforeAll(() => events.push('inner:beforeAll'));
        test.afterAll(() => events.push('inner:afterAll'));
        test.beforeEach(() => events.push('inner:beforeEach'));
        test.afterEach(() => events.push('inner:afterEach'));
        test('body', () => {
          events.push('body');
          expect(events.length > 0).toBe(true);
        });
      });
    });
  `);
  const res = runHost(spec, 'run', { title: 'outer › inner › body' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    res.stdout.trim(),
    'ORDER=root:beforeAll,outer:beforeAll,inner:beforeAll,root:beforeEach,outer:beforeEach,inner:beforeEach,body,inner:afterEach,outer:afterEach:1,outer:afterEach:2,root:afterEach,inner:afterAll,outer:afterAll,root:afterAll',
  );
});

test('page override, describe.use isolation, beforeAll skip/guard, and TypeScript example discovery', async t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'extra.spec.mjs', `
    import { test, expect } from '@playwright/test';
    const order = [];
    const custom = test.extend({
      val: ['base', { option: true }],
      page: async ({ page }, use) => {
        order.push('page-override:setup');
        await use(page);
        order.push('page-override:teardown');
      },
    });

    custom.describe('use-a', () => {
      custom.use({ val: 'A' });
      custom('sees A', async ({ val, page }) => {
        expect(val).toBe('A');
        expect(await page.title()).toBe('mock-chromium');
        console.log('ORDER=' + order.join(','));
      });
    });

    custom.describe('use-b', () => {
      custom('sees base', async ({ val }) => {
        expect(val).toBe('base');
      });
    });

    custom.describe('beforeAll skip', () => {
      custom.beforeAll(() => {
        console.log('beforeAll-ran');
        test.skip(true, 'env missing');
      });
      custom.afterAll(() => { console.log('afterAll-ran'); });
      custom('t1', () => { console.log('t1-ran'); });
      custom('t2', () => { console.log('t2-ran'); });
    });

    custom.describe('beforeAll bad dep', () => {
      custom.beforeAll(({ page }) => { void page; });
      custom('should fail setup', () => {});
    });

    custom.describe('manual context cleanup', () => {
      custom('tracks contexts', async ({ browser }) => {
        const count = browser.contexts().length;
        console.log('CTX=' + count);
        await browser.newContext();
      });
      custom('next sees clean browser', async ({ browser }) => {
        console.log('CTX=' + browser.contexts().length);
      });
    });

    custom.describe.serial('serial variants', () => {
      custom('a', () => {});
    });
    custom.describe.parallel('parallel variants', () => {
      custom('b', () => {});
    });
  `);

  const useRes = await runServe(spec, [
    { title: 'use-a › sees A', retry: 0 },
    { title: 'use-b › sees base', retry: 0 },
    { title: 'beforeAll skip › t1', retry: 0 },
    { title: 'beforeAll skip › t2', retry: 0 },
    { title: 'manual context cleanup › tracks contexts', retry: 0 },
    { title: 'manual context cleanup › next sees clean browser', retry: 0 },
  ]);
  assert.equal(useRes.code, 0, useRes.stderr);
  assert.equal(useRes.lines[0].ok, true);
  assert.match(useRes.lines[0].stdout, /ORDER=page-override:setup/);
  assert.equal(useRes.lines[1].ok, true);
  assert.equal(useRes.lines[2].ok, true);
  assert.equal(useRes.lines[2].status, 'skipped');
  assert.match(useRes.lines[2].stdout, /beforeAll-ran/);
  assert.doesNotMatch(useRes.lines[2].stdout, /t1-ran/);
  assert.equal(useRes.lines[3].ok, true);
  assert.equal(useRes.lines[3].status, 'skipped');
  assert.doesNotMatch(useRes.lines[3].stdout, /beforeAll-ran/);
  assert.doesNotMatch(useRes.lines[3].stdout, /t2-ran/);
  assert.match(useRes.lines[4].stdout, /afterAll-ran\nCTX=0/);
  assert.equal(useRes.lines[5].stdout.trim(), 'CTX=0');

  const badAll = runHost(spec, 'run', { title: 'beforeAll bad dep › should fail setup' });
  assert.equal(badAll.status, 1);
  assert.match(badAll.stderr, /"context" and "page" fixtures are not supported in "beforeAll"/);

  const guestPath = fileURLToPath(new URL('../../examples/guest.spec.ts', import.meta.url));
  const guestList = runHost(guestPath, 'list');
  assert.equal(guestList.status, 0, guestList.stderr);
  assert.deepEqual(JSON.parse(guestList.stdout), [
    'Gästeliste › trägt einen Gast ein',
    'Gästeliste › beginnt mit leerem Formular',
  ]);
});

test('async describe registers nested fixtures in the right suite and surfaces discovery failures', t => {
  const dir = withTempDir(t);
  const spec = writeSpec(dir, 'suites.spec.ts', `
    import { test, expect } from '@playwright/test';
    test.describe('outer', async () => {
      await Promise.resolve();
      test.use({locale: 'de-DE'});
      test.describe('inner', async () => {
        await Promise.resolve();
        test('child', async ({ locale }) => expect(locale).toBe('de-DE'));
      });
    });
    test('sibling', async ({ locale }) => expect(locale).toBeUndefined());
  `);
  const result = runHost(spec, 'list');
  assert.equal(result.status, 0, result.stderr);
  const titles = JSON.parse(result.stdout);
  assert.deepEqual(titles.sort(), ['outer › inner › child', 'sibling']);
  for (const title of titles) {
    const run = runHost(spec, 'run', {title});
    assert.equal(run.status, 0, run.stderr);
  }
  const broken = writeSpec(dir, 'broken.spec.ts', `
    import { test } from '@playwright/test';
    test.describe('bad', async () => { await Promise.resolve(); throw Error('async registration failed'); });
  `);
  const failed = runHost(broken, 'list');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /async registration failed/);
});

test('standby launch respects an executable selected by the spec', async t => {
  const dir = withTempDir(t);
  const file = writeSpec(dir, 'env.spec.mts', `
    import { test, expect } from '@playwright/test';
    process.env.CHROMIUM = 'changed-chromium';
    test('env', async ({page}) => expect(await page.title()).toBe('changed-chromium'));
  `);
  const result = await runServe('', [{file, title:'env', retry:0}], {env:{BLOOD_PRELAUNCH:'1'}});
  assert.equal(result.lines[0]?.ok, true, JSON.stringify(result));
});

test('the precreated page fixture waits for binding setup', async () => {
  const {createBaseFixturePool} = await import('../test.js');
  const page = {_bindingSetup:Promise.reject(Error('binding failed'))};
  const context = {_precreatedPage:page};
  const fixture = createBaseFixturePool().get('page');
  await assert.rejects(fixture.fn({context}, () => assert.fail('test ran before binding setup')), /binding failed/);
});

test('standby launch resolves a relative Chromium path again after chdir', async t => {
  const first = withTempDir(t), second = realpathSync(withTempDir(t));
  // The mock driver reports the selected path without launching the executable.
  for (const dir of [first, second]) writeFileSync(join(dir, 'browser'), '', {mode:0o755});
  const file = writeSpec(second, 'cwd.spec.mts', `
    import { test, expect } from '@playwright/test';
    process.chdir(${JSON.stringify(second)});
    test('cwd', async ({page}) => expect(await page.title()).toBe(${JSON.stringify(join(second, 'browser'))}));
  `);
  const result = await runServe('', [{file, title:'cwd', retry:0}], {
    cwd:first, env:{BLOOD_PRELAUNCH:'1', CHROMIUM:'./browser'},
  });
  assert.equal(result.lines[0]?.ok, true, JSON.stringify(result));
});
