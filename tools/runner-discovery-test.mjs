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
  return status === 2 ? result.stderr : JSON.parse(result.stdout);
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
  assert.match(run(['--project','unknown'], 2), /Unknown project/);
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
  assert.match(run(['--isolate-tests', '--reuse-browser', direct], 2, plain), /Conflicting worker options/);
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
  console.log('Config discovery and execution passed');
} finally { rmSync(dir, {recursive:true, force:true}); }
