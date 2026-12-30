// Trusted, browser-free projects outside the checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'blood project #'));
function write(name, source) {
  const path = join(dir, name);
  mkdirSync(dirname(path), {recursive:true});
  writeFileSync(path, source);
}
function run(args, status = 0, cwd = dir) {
  const result = spawnSync(process.execPath, ['client/project-cli.mjs', cwd, '--json', ...args], {
    encoding:'utf8', timeout:20000, env:{ ...process.env, BLOOD_LAST_FAILED_FILE:join(dir, 'last.json') },
  });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stdout + result.stderr);
  return result.stdout ? JSON.parse(result.stdout) : result.stderr;
}

try {
  write('package.json', '{"type":"module"}');
  write('tsconfig.json', `{ // aliases relative to the project
    "compilerOptions": { "checkers": 1, "paths": { "@lib/*": ["missing/*", "lib/*"], "@fixtures": ["support"] }, },
  }`);
  write('playwright.config.mts', `
    import { defineConfig } from '@playwright/test';
    import { name } from '@lib/settings.js';
    export default defineConfig({ testDir: './checks', use: { baseURL: 'https://example.invalid' },
      testIgnore: '**/ignored/**', projects: [
        { name, testMatch: /case\\.ts$/, use: { flavor: 'mint' } },
        { name: 'other', testMatch: ['**/*.test.mts'], use: { browserName: 'webkit' } },
      ] });
  `);
  write('lib/settings.ts', "export const name: string = 'desktop';");
  write('support/index.ts', `
    import { test as base } from 'playwright/test';
    export { expect } from '@playwright/test';
    export const test = base.extend<{ flavor: string, label: string }>({
      flavor: ['plain', { option: true }],
      label: async ({ flavor }, use) => { await use(flavor + '!'); },
    });
  `);
  write('checks/nested/case.ts', `
    import { test, expect } from '@fixtures';
    import { name } from '../../lib/settings.js';
    import { value } from './value.js';
    test('fixture', ({ label, baseURL }, info) => {
      expect(label).toBe('mint!');
      expect(info.project.name).toBe(name);
      expect(baseURL).toBe('https://example.invalid');
      expect(value).toBe(1);
    });
  `);
  write('checks/nested/value.ts', 'export const value = 0');
  write('checks/nested/value.js', 'export const value = 1');
  write('checks/ignored/case.ts', "throw Error('ignored')");
  write('checks/node_modules/case.ts', "throw Error('dependency')");
  write('checks/other.test.mts', `
    import { test, expect } from '@fixtures';
    import { name } from './helper.mjs';
    test('second', ({ browserName, label }, info) => {
      expect(info.project.name).toBe(name);
      expect(label).toBe('plain!');
      expect(browserName).toBe('webkit');
    });
  `);
  write('checks/helper.mts', "export const name = 'other';");
  const expected = [['desktop','chromium','fixture'], ['other','webkit','second']];
  const ids = report => report.specs.map(s => [s.project,s.browser,s.title]);
  assert.deepEqual(ids(run(['--list'])), expected);
  const executed = run(['--config', join(dir,'playwright.config.mts')], 0, resolve('.'));
  assert.deepEqual(ids(executed), expected);
  assert.deepEqual(executed.stats, {expected:2, unexpected:0, flaky:0});
  assert.deepEqual(ids(run([dir, '--project=desktop','--list'], 0, resolve('.'))), expected.slice(0,1));
  assert.match(run(['--project','unknown'], 1), /Project\(s\) "unknown" not found/);
  write('checks/other.test.mts', "import './absent.js';");
  assert.match(run(['--project=other','--list'], 1).specs[0].error, /absent/);
  rmSync(join(dir, 'package.json'));
  write('minimal/playwright.config.ts', `
    import { defineConfig } from '@playwright/test';
    export default defineConfig({ testMatch: '**/custom.cts' });
  `);
  write('minimal/custom.cts', `
    const { test, expect } = require('@playwright/test');
    const { name } = require('../lib/settings.js');
    test('commonjs', () => expect(name).toBe('desktop'));
  `);
  const minimal = run(['-c', 'minimal']);
  assert.deepEqual(ids(minimal), [['', 'chromium', 'commonjs']]);
  assert.equal(minimal.stats.expected, 1);

  // Both worker modes share processes between files, unless isolated.
  const pids = report => new Set(report.specs.map(s => s.attempts[0].stdout.trim())).size;
  for (const file of ['a','b','c','d'])
    write('shared/' + file + '.spec.mts', `import { test } from '@playwright/test';
      for (const n of [1,2]) test('${file} ' + n, () => console.log(process.pid));`);
  const direct = join(dir, 'shared/a.spec.mts');
  const plain = join(dir, 'plain');
  mkdirSync(plain);
  assert.equal(pids(run(['--workers=1', direct], 0, plain)), 1);
  assert.equal(pids(run(['-j', '1', '--isolate-tests', direct], 0, plain)), 2);
  assert.match(run(['--isolate-tests', '--reuse-browser', direct], 1, plain), /Conflicting worker options/);
  write('shared/playwright.config.mjs', 'export default { fullyParallel:true, workers:2 };');
  const shared = run(['-c', 'shared']);
  assert.equal(shared.stats.expected, 8);
  assert.equal(pids(shared), 2);
  assert.equal(pids(run(['-c', 'shared', '--isolate-tests'])), 8);

  // Isolated files are discovered apart, so titles may use module state.
  write('titles/count.mts', 'let n = 0; export const next = () => ++n;');
  for (const file of ['a','b'])
    write('titles/' + file + '.spec.mts', `import { test } from '@playwright/test';
      import { next } from './count.mjs';
      test('title ' + next(), () => {});`);
  write('titles/playwright.config.mjs', 'export default { workers:2 };');
  assert.equal(run(['-c', 'titles', '--isolate-tests']).stats.expected, 2);

  // Idle workers take over single tests of a fully parallel file. A serial
  // group stays together and in order.
  const signals = `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    const signal = name => writeFileSync(new URL(name, import.meta.url), 'done');
    async function waitFor(name) {
      const end = Date.now() + 10000;
      while (!existsSync(new URL(name, import.meta.url))) {
        if (Date.now() >= end) throw Error('Missing signal: ' + name);
        await delay(10);
      }
    }`;
  write('share/a.spec.mjs', signals + `import { test, expect } from '@playwright/test';
    test('slow', async () => {
      console.log(process.pid);
      await Promise.all(Array.from({length:12}, (_, i) => waitFor('done-' + i)));
    });
    const done = i => { console.log(process.pid); signal('done-' + i); };
    for (let i = 0; i < 4; ++i) test('before ' + i, () => done(i));
    let seen = 0;
    test.describe.serial('group', () => {
      for (let i = 0; i < 4; ++i) test('step ' + i, () => { expect(seen++).toBe(i); done(i + 4); });
    });
    for (let i = 0; i < 4; ++i) test('after ' + i, () => done(i + 8));`);
  write('share/playwright.config.mjs', 'export default { fullyParallel:true, workers:2 };');
  const divided = run(['-c', 'share']);
  assert.equal(divided.stats.expected, 13);
  const slowPid = divided.specs.find(s => s.title === 'slow').attempts[0].stdout;
  assert.equal(divided.specs.filter(s => s.attempts[0].stdout === slowPid).length, 1);
  // The cut must move before a trailing serial group. Check actual processes
  // and ordering without assuming anything about how fast each worker starts.
  write('tail/playwright.config.mjs', 'export default { fullyParallel:true, workers:2 };');
  write('tail/a.spec.mjs', `import { test, expect } from '@playwright/test';
    test('independent', () => console.log(process.pid));
    test.describe.serial('tail', () => {
      let seen = 0;
      for (let i = 0; i < 4; ++i) test('step ' + i, () => {
        expect(seen++).toBe(i);
        console.log(process.pid);
      });
    });`);
  const tail = run(['-c', 'tail']);
  assert.equal(tail.stats.expected, 5);
  assert.equal(pids(tail), 2);

  // The second worker finishes H3/H4 while H1 is active. The nested serial
  // test must not make H2 available for stealing from H1's hook block.
  write('span/playwright.config.mjs', 'export default { fullyParallel:true, workers:2 };');
  write('span/a.spec.mjs', signals + `import { test, expect } from '@playwright/test';
    test.describe('X', () => {
      let started = false;
      test.beforeAll(() => { started = false; });
      test('H1', async () => { started = true; await waitFor('ready'); });
      test.describe.serial('nested', () => test('T', () => {}));
      test('H2', () => expect(started).toBe(true));
    });
    test.describe('Y', () => {
      test.beforeAll(() => {});
      test('H3', () => {});
      test('H4', () => signal('ready'));
    });`);
  assert.equal(run(['-c', 'span']).stats.expected, 5);

  // Three groups, two workers. The other pool cannot finish until A has
  // started. Only then can C start and expose more work to A's worker.
  write('late/playwright.config.mjs', 'export default { fullyParallel:true, workers:2 };');
  write('late/a.spec.mjs', signals + `import { test, expect } from '@playwright/test';
    const other = test.extend({ marker: [async ({}, use) => use(1), {scope:'worker'}] });
    let setups = 0;
    test.beforeAll(() => { ++setups; });
    test.describe.serial('first', () => test('A', async () => { signal('a'); await waitFor('c'); }));
    other('B', async ({marker}) => { await waitFor('a'); });
    test.describe.serial('third', () => test('C', async () => { signal('c'); await waitFor('e'); }));
    test.describe.serial('fourth', () => test('D', () => {}));
    test.describe.serial('last', () => test('E', () => { signal('e'); expect(setups).toBe(1); }));`);
  assert.equal(run(['-c', 'late']).stats.expected, 5);

  write('hooks/playwright.config.mjs', 'export default { fullyParallel:true, workers:1 };');
  write('hooks/a.spec.mjs', `import { test, expect } from '@playwright/test';
    let setups = 0;
    test.beforeAll(() => { ++setups; });
    test('before', () => expect(setups).toBe(1));
    test.describe.serial('series', () => test('middle', () => expect(setups).toBe(1)));
    test('after', () => expect(setups).toBe(1));`);
  assert.equal(run(['-c', 'hooks']).stats.expected, 3);

  write('override/playwright.config.mjs', 'export default { fullyParallel:true, workers:1, projects:[{workers:4}] };');
  write('override/a.spec.mjs', `import { test } from '@playwright/test';
    test.beforeAll(() => {});
    for (let i = 0; i < 4; ++i) test('case ' + i, () => console.log(process.pid));`);
  const override = run(['-c', 'override']);
  assert.equal(pids(override), 4);
  // Without "type": "module" sources compile to require() calls, which need
  // the same extensions, aliases and built-in test module as imports.
  write('commonjs/package.json', '{}');
  write('commonjs/tsconfig.json', '{"compilerOptions":{"target":"es5","baseUrl":".","paths":{"@lib/*":["./lib/*"]}}}');
  write('commonjs/playwright.config.ts', `import { defineConfig } from '@playwright/test';
    import { testDir } from './settings';
    export default defineConfig({ testDir });`);
  write('commonjs/settings.ts', "export const testDir: string = './checks';");
  write('commonjs/lib/value.ts', "import { join } from 'path'; import { one } from './nested'; export const value: string = join('a', one);");
  write('commonjs/lib/nested/index.ts', "export const one: string = 'b';");
  write('commonjs/checks/constants.ts', 'export const count: number = 1;');
  write('commonjs/checks/built.ts', "throw Error('source')");
  write('commonjs/checks/built.js', 'exports.built = true;');
  write('commonjs/checks/a.spec.ts', `import { test, expect } from '@playwright/test';
    import { count } from './constants';
    import { built } from './built';
    import { value } from '@lib/value';
    test('commonjs', () => {
      expect([built, count, value]).toEqual([true, 1, require('path').join('a', 'b')]);
      expect(require.resolve('./constants')).toBe(require('path').join(__dirname, 'constants.ts'));
    });`);
  assert.equal(run([], 0, join(dir, 'commonjs')).stats.expected, 1);

  // CommonJS projects can import JSON without ESM import attributes.
  write('json/package.json', '{}');
  write('json/playwright.config.ts', 'export default {};');
  write('json/data.json', '{"answer":42}');
  write('json/helper.ts', "import data from './data.json'; export const value = data;");
  write('json/a.spec.ts', `import { test, expect } from '@playwright/test';
    import { value } from './helper';
    test('json', () => expect(value.answer).toBe(42));`);
  assert.equal(run([], 0, join(dir, 'json')).stats.expected, 1);

  // Preloads from NODE_OPTIONS run in the project, not in the package folder.
  write('preload/package.json', '{"type":"module"}');
  write('preload/node_modules/setup/package.json', '{"exports":{"./register":"./register.cjs"}}');
  write('preload/node_modules/setup/register.cjs', 'globalThis.required = process.cwd();');
  write('preload/with space.mjs', 'globalThis.imported = globalThis.required;');
  write('preload/playwright.config.mjs', `process.env.NODE_OPTIONS = '--import "./with space.mjs" "--require=setup/register" --title="x -r y" --no-warnings';
    export default {};`);
  write('preload/a.spec.mjs', `import { test, expect } from '@playwright/test';
    test('preload', () => {
      expect([globalThis.required, globalThis.imported]).toEqual([process.cwd(), process.cwd()]);
      expect(process.env.NODE_OPTIONS).toContain('--require=setup/register');
      expect(process.title).toBe('x -r y');
      expect(process.env.BLOOD_NODE_OPTIONS).toBe(undefined);
    });`);
  assert.equal(run([], 0, join(dir, 'preload')).stats.expected, 1);
  write('frozen/playwright.config.mjs', `process.env.NODE_OPTIONS = '--require ./patch.cjs --import ./setup.mjs --frozen-intrinsics --no-warnings';
    export default {};`);
  write('frozen/setup.mjs', 'globalThis.imported = true;');
  write('frozen/patch.cjs', `
    Object.defineProperty(Array.prototype, 'reviewPatch', {value:123});
    if (!process.env.PRELOAD_CHILD) {
      globalThis.childSetup = require('node:child_process').execFileSync(process.execPath,
        ['-e', 'console.log([].reviewPatch, globalThis.imported)'],
        {encoding:'utf8', timeout:5000, env:{...process.env, PRELOAD_CHILD:'1'}}).trim();
    }`);
  write('frozen/a.spec.mjs', `import { test, expect } from '@playwright/test';
    test('preload before freeze', () => {
      expect(globalThis.childSetup).toBe('123 true');
      expect([].reviewPatch).toBe(123);
      expect(Object.isFrozen(Array.prototype)).toBe(true);
    });`);
  assert.equal(run([], 0, join(dir, 'frozen')).stats.expected, 1);
  // The same holds when one project imports several files with reused workers.
  write('state/count.mts', 'let n = 0; export const next = () => ++n; export const current = () => n;');
  for (const file of ['a','b','c'])
    write('state/' + file + '.spec.mts', `import { test, expect } from '@playwright/test';
      import { next, current } from './count.mjs';
      const own = next();
      test('state ${file}', () => expect(current()).toBe(own));`);
  write('state/playwright.config.mjs', 'export default { workers:1 };');
  assert.equal(run(['-c', 'state']).stats.expected, 3);

  // A setup project can generate and remove the tests of its dependents.
  write('generated/playwright.config.mjs', `export default { projects:[
    { name:'setup', testMatch:'setup.mjs' },
    { name:'main', testMatch:'*.spec.mjs', dependencies:['setup'] },
  ] };`);
  const sample = name => "import { test } from '@playwright/test'; test('" + name + "', () => {});";
  write('generated/a.spec.mjs', sample('a'));
  write('generated/old.spec.mjs', sample('old'));
  write('generated/setup.mjs', `import { test } from '@playwright/test';
    import { rmSync, writeFileSync } from 'node:fs';
    test('setup', () => {
      writeFileSync(new URL('./b.spec.mjs', import.meta.url), ${JSON.stringify(sample('b'))});
      rmSync(new URL('./old.spec.mjs', import.meta.url));
    });`);
  assert.deepEqual(run(['-c', 'generated']).specs.map(s => s.title), ['setup', 'a', 'b']);

  for (const preprocess of ['', 'preprocess() {}']) {
    write('generated/old.spec.mjs', sample('old'));
    write('generated/reporter.mjs', `export default class {
      ${preprocess}
      onBegin(config, suite) { this.suite = suite; this.seen = []; }
      onTestEnd(test) { this.seen.push(test.title); }
      onEnd() {
        if (this.seen.sort().join() !== 'a,b,setup' ||
            this.suite.allTests().map(t => t.title).sort().join() !== 'a,b,setup') throw Error('stale suite');
      }
    }`);
    rmSync(join(dir,'generated/b.spec.mjs'), {force:true});
    assert.deepEqual(run(['-c', 'generated', '--reporter=./reporter.mjs']).specs.map(s => s.title), ['setup', 'a', 'b']);
  }

  // The dependent project can also start without any files.
  write('empty-generated/playwright.config.mjs', `export default {projects:[
    {name:'setup', testMatch:'setup.mjs'},
    {name:'main', testMatch:'*.spec.mjs', dependencies:['setup']},
  ]};`);
  write('empty-generated/setup.mjs', `import {test} from '@playwright/test';
    import {writeFileSync} from 'node:fs';
    test('setup', () => writeFileSync(new URL('./b.spec.mjs', import.meta.url), ${JSON.stringify(sample('b'))}));`);
  write('empty-generated/reporter.mjs', 'export default class { preprocess() {} }');
  assert.deepEqual(run(['-c','empty-generated','--project=main','--reporter=./reporter.mjs']).specs.map(s => s.title), ['setup', 'b']);

  // A standby worker boots outside the checkout, where no client/errors.js exists.
  const host = spawnSync(process.execPath, [resolve('client/spec-host.mjs'), '', 'serve', '', 'chromium', '0'], {
    cwd:join(dir, 'state'), encoding:'utf8', timeout:20000,
    input:JSON.stringify({title:'state a', retry:0, file:'a.spec.mts', next:'', repeat:0}) + '\n',
  });
  assert.equal(host.status, 0, host.stderr);
  assert.equal(JSON.parse(host.stdout).ok, true, host.stdout);
  // A broken standby discovery must not get a second import.
  write('exit/playwright.config.mjs', 'export default { workers:1 };');
  write('exit/exit.spec.mjs', `import {test} from '@playwright/test';
    import {existsSync, writeFileSync} from 'node:fs';
    const marker = new URL('./seen', import.meta.url);
    if (!existsSync(marker)) { writeFileSync(marker, 'first'); process.exit(17); }
    test('hidden failure', () => {});`);
  const broken = run(['-c', 'exit'], 1);
  assert.equal(broken.stats.unexpected, 1);
  assert.match(JSON.stringify(broken.specs), /Discovery failed: exit 17/);

  // Files importing node:test during project-list must not run tests on exit and
  // break discovery of valid Playwright specs in the same project.
  write('mixed/playwright.config.mjs', 'export default { testDir: "." };');
  write('mixed/valid.spec.mjs', `import { test } from '@playwright/test'; test('pw ok', () => {});`);
  write('mixed/node-runner.test.mjs', `import { test } from 'node:test'; test('boom', () => { throw Error('should not run during discovery'); });`);
  const mixed = run(['-c', 'mixed', '--list'], 1);
  assert.ok(mixed.specs.some(s => s.title === 'pw ok'));
  assert.ok(mixed.specs.some(s => s.path.endsWith('node-runner.test.mjs') && /No test titles returned/.test(s.error)));

  // Uncaught crash during project-list caps buffered stderr in bytes (64 KiB)
  // and flushes the full crash message before exiting.
  write('crash/playwright.config.mjs', 'export default { testDir: "." };');
  write('crash/boom.spec.mjs', `
    process.stderr.write('€'.repeat(40000));
    setImmediate(() => { throw new Error('uncaught-discovery-sentinel'); });
    await new Promise(resolve => setTimeout(resolve, 250));
  `);
  const crash = run(['-c', 'crash', '--list'], 1);
  const crashError = crash.specs[0]?.error ?? '';
  assert.match(crashError, /uncaught-discovery-sentinel/);
  assert.ok(!crashError.includes('\uFFFD'), 'truncated stderr must not split a UTF-8 codepoint');
  assert.ok(Buffer.byteLength(crashError, 'utf8') < 70000, `expected capped stderr, got ${Buffer.byteLength(crashError, 'utf8')} bytes`);

  // Catalog completion must not overtake crash exit while buffered stderr is flushing.
  write('crash-race/playwright.config.mjs', 'export default { testDir: "." };');
  write('crash-race/race.spec.mjs', `
    import { test } from '@playwright/test';
    test('registered before crash', () => {});
    process.stderr.write('x'.repeat(65536));
    await new Promise(resolve => setImmediate(() => {
      resolve();
      throw new Error('crash-race-sentinel');
    }));
  `);
  const race = run(['-c', 'crash-race', '--list'], 1);
  assert.match(race.specs[0]?.error ?? '', /crash-race-sentinel/);

  // Detached rejected promises created during module load must fail discovery instead
  // of being suppressed by process.exit(0).
  write('reject/playwright.config.mjs', 'export default { testDir: "." };');
  write('reject/unhandled.spec.mjs', `
    import { test } from '@playwright/test';
    test('registered before rejection', () => {});
    Promise.reject(new Error('detached-rejection-sentinel'));
  `);
  const rejected = run(['-c', 'reject', '--list'], 1);
  assert.match(rejected.specs[0]?.error ?? '', /detached-rejection-sentinel/);
  // A spec may signal failure during import without throwing.
  write('exit-code/playwright.config.mjs', 'export default { testDir: "." };');
  write('exit-code/fail.spec.mjs', `
    import { test } from '@playwright/test';
    test('registered before failure', () => {});
    process.exitCode = 1;
  `);
  run(['-c', 'exit-code', '--list'], 1);
  console.log('Config discovery and execution passed');
} finally { rmSync(dir, {recursive:true, force:true}); }
