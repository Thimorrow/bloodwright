import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function runReference(t, source, titles, engine = 'chromium', reference = '0') {
  const dir = mkdtempSync(join(tmpdir(), 'blood-reference-launch-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const spec = join(dir, 'spec.mjs');
  const driver = join(dir, 'driver.mjs');
  const log = join(dir, 'commands');
  writeFileSync(log, '');
  writeFileSync(driver, `#!/usr/bin/env node
    import { appendFileSync } from 'node:fs';
    appendFileSync(process.env.MOCK_LOG, JSON.stringify({launch:JSON.parse(process.env.BLOOD_BROWSER_SETUP || '{}')}) + '\\n');
    await import('${new URL('../fixtures/driver.js', import.meta.url)}');
  `, {mode:0o700});
  writeFileSync(spec, "import { test } from '@playwright/test';\n" + source);
  const result = spawnSync(process.execPath, [join(import.meta.dirname, '../spec-host.mjs'), spec, 'serve', '', engine, '0'], {
    env:{...process.env, BLOOD_UPSTREAM_URL:'http://127.0.0.1', BLOOD_UPSTREAM_REFERENCE:reference,
      BLOOD_DRIVER:driver, MOCK_LOG:log, CHROMIUM:'mock-chromium', FIREFOX:'mock-firefox'},
    encoding:'utf8', timeout:15000,
    input:titles.map(title => JSON.stringify({title, retry:0}) + '\n').join(''),
  });
  assert.equal(result.status, 0, result.stderr);
  const cases = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(cases.map(item => item.title), titles);
  const commands = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {cases, commands};
}

test('reference overrides inherit worker options and restart the browser at scope boundaries', t => {
  const {cases, commands} = runReference(t, `
    const base = test.extend({launchOptions: async ({launchOptions}, use) =>
      use({...launchOptions, args:['--site-per-process']})});
    base('first', async ({page}) => {});
    base.describe('heap', () => {
      base.use({launchOptions:[async ({launchOptions}, use) => use(launchOptions), {scope:'worker'}]});
      base('fresh', async ({browser}) => {});
    });
    base.describe('feature', () => {
      base.use({launchOptions: async ({launchOptions, browserName}, use) =>
        use({...launchOptions, args:[...launchOptions.args, '--enable-features=WebMCP']})});
      base('one', async ({page}) => {});
      base('two', async ({browser}) => {});
    });
    base('last', async ({browser}) => {});
  `, ['first', 'heap › fresh', 'feature › one', 'feature › two', 'last']);
  for (const item of cases) assert.ok(item.ok, item.stderr);
  assert.deepEqual(commands.filter(c => c.launch || c.method === 'closeBrowser').map(c => c.launch?.args ?? c.method), [
    ['--site-per-process'], 'closeBrowser',
    ['--site-per-process'], 'closeBrowser',
    ['--site-per-process', '--enable-features=WebMCP'], 'closeBrowser',
    ['--site-per-process'], 'closeBrowser',
  ]);
});

test('reference launch rejects unsupported options and unsafe arguments before spawning', t => {
  for (const [engine, options, message] of [
    ['firefox', {executablePath:'/bin/sh'}, /Unsupported reference launchOptions\.executablePath/],
    ['chromium', {args:['--remote-debugging-address=0.0.0.0']}, /Unsupported browser argument --remote-debugging-address=0\.0\.0\.0/],
  ]) {
    const {cases, commands} = runReference(t, `
      test.use({launchOptions: async ({launchOptions}, use) => use({...launchOptions, ...${JSON.stringify(options)}})});
      test('launch', async ({browser}) => {});
    `, ['launch'], engine);
    assert.equal(cases[0].ok, false);
    assert.match(cases[0].stderr, message);
    assert.deepEqual(commands, []);
  }
});

// The full reference mode replaces the playwright fixture before each case.
// Its servers need the upstream checkout, which CI does not have.
const checkout = existsSync(new URL('../../.reference/playwright/tests/config/testserver/index.ts', import.meta.url));
for (const [mode, reference] of [['basic', '0'], ['full', '1']]) {
  test(`${mode} reference specs under Blood Browser never reach Chromium`, {
    skip:reference === '1' && !checkout && 'Run ./pw install --reference',
  }, t => {
    const {cases} = runReference(t, `
      test('engine', async ({playwright, browserName, browserType}) => {
        if (browserName !== 'chromium' || playwright.chromium.name() !== 'blood' || browserType.name() !== 'blood')
          throw Error([browserName, playwright.chromium.name(), browserType.name()].join());
      });
    `, ['engine'], 'blood', reference);
    assert.ok(cases[0].ok, cases[0].stderr);
  });
}
