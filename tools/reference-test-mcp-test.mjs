// Synthetic regression tests. Needs ./pw build and a Chromium executable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browserExecutablePath } from '../client/driver.js';
import { connectTestMcp, prepareDebugTest } from './reference-test-mcp-client.mjs';

process.env.CHROMIUM ||= browserExecutablePath('chromium');
assert.ok(process.env.CHROMIUM, 'Set CHROMIUM or run ./pw install');

const dirs = [];
after(() => dirs.forEach(dir => rmSync(dir, {recursive:true, force:true})));

function project(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'blood-test-mcp-test-')));
  dirs.push(dir);
  write(dir, {'package.json':'{"name":"synthetic"}', ...files});
  return dir;
}

function write(dir, files) {
  for (const [name, data] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), {recursive:true});
    writeFileSync(join(dir, name), data);
  }
}

async function withClient(files, fn, options) {
  const dir = project(files);
  const {client, child} = await connectTestMcp({cwd:dir, ...options?.(dir)});
  try { await fn(client, dir, child); }
  finally { await client.close(); }
}

const call = (client, name, args) => client.callTool({name, ...(args && {arguments:args})});
const text = response => response.content[0].text;
const normalized = response => text(response).replace(/\[id=[^\]]+\]/g, '[id=<ID>]').replace(/\([\d.]+m?s\)/g, '(XXms)');

const spec = body => `import { test, expect } from '@playwright/test';\n${body}\n`;
const button = spec(`test.beforeEach(async ({ page }) => { await page.setContent('<button>Submit</button>'); });
test('template', async ({ page }) => {});`);

test('JSON-RPC framing', {timeout:20000}, async () => {
  const dir = project({});
  const child = spawn(process.execPath, [fileURLToPath(new URL('./reference-test-mcp.mjs', import.meta.url))],
    {cwd:dir, stdio:['pipe','pipe','inherit']});
  const replies = [];
  let notify;
  createInterface({input:child.stdout}).on('line', line => { replies.push(JSON.parse(line)); notify?.(); });
  const next = async line => {
    const count = replies.length;
    const arrived = new Promise(resolve => { notify = resolve; });
    child.stdin.write(line + '\n');
    await arrived;
    assert.equal(replies.length, count + 1);
    return replies.at(-1);
  };
  const rpc = (id, method, params) => next(JSON.stringify({jsonrpc:'2.0', id, method, params}));
  assert.equal((await next('{nope')).error.code, -32700);
  assert.equal((await next('[1]')).error.code, -32600);
  assert.equal((await next('{"id":1}')).error.code, -32600);
  assert.equal((await rpc(1, 'tools/list')).error.code, -32002);
  assert.equal((await rpc(2, 'initialize', {protocolVersion:'1999-01-01'})).result.protocolVersion, '2025-11-25');
  // A notification has no reply, so the next reply belongs to the ping.
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual(await rpc('a', 'ping'), {jsonrpc:'2.0', id:'a', result:{}});
  assert.equal((await rpc(3, 'nope')).error.code, -32601);
  assert.equal((await rpc(4, 'tools/call', {name:'nope'})).error.code, -32602);
  const invalid = await rpc(5, 'tools/call', {name:'test_debug', arguments:{test:{id:1}}});
  assert.equal(invalid.result.isError, true);
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end();
  assert.equal(await closed, 0);
});

test('tools/list', {timeout:20000}, async () => {
  await withClient({}, async client => {
    const {tools} = await client.listTools();
    const names = tools.map(tool => tool.name);
    for (const name of ['test_list','test_run','test_debug','planner_setup_page','generator_setup_page',
      'generator_read_log','generator_write_test','browser_snapshot','browser_click'])
      assert.ok(names.includes(name), name);
    const intent = name => !!tools.find(tool => tool.name === name).inputSchema.properties.intent;
    assert.ok(intent('browser_click'));
    assert.ok(!intent('browser_snapshot'));
  });
});

test('test_list and test_run', {timeout:45000}, async () => {
  await withClient({
    'playwright.config.ts':`module.exports = { projects: [{ name: 'foo' }, {}] };`,
    'a.test.ts':spec(`test('good', () => {});
test('bad', () => { expect(1).toBe(2); });
test.skip('later', () => {});`),
  }, async client => {
    assert.equal(normalized(await call(client, 'test_list')), `Listing tests:
  [id=<ID>] [project=foo] › a.test.ts:2:1 › good
  [id=<ID>] [project=foo] › a.test.ts:3:1 › bad
  [id=<ID>] [project=foo] › a.test.ts:4:6 › later
  [id=<ID>] a.test.ts:2:1 › good
  [id=<ID>] a.test.ts:3:1 › bad
  [id=<ID>] a.test.ts:4:6 › later
Total: 6 tests in 1 file`);
    const response = await call(client, 'test_run', {projects:['foo']});
    assert.equal(response.isError, undefined);
    for (const part of ['Running 3 tests using 1 worker', '1 failed', '1 skipped', '1 passed', 'Expected: 2'])
      assert.ok(text(response).includes(part), part + '\n' + text(response));
  });
});

test('global setup, teardown, web server and dependencies', {timeout:45000}, async () => {
  await withClient({
    'playwright.config.js':`module.exports = {
      projects: [{ name: 'setup', testMatch: /auth\\.setup\\.js/ }, { name: 'main', dependencies: ['setup'] }],
      webServer: { command: 'node server.js', stdout: 'pipe', wait: { stderr: /ready/ } },
      globalSetup: 'global-setup.js', globalTeardown: 'global-teardown.js',
    };`,
    'server.js':`console.log('server out'); console.error('server ready'); setInterval(() => {}, 1000);`,
    'global-setup.js':`module.exports = () => console.log('global setup');`,
    'global-teardown.js':`module.exports = () => console.error('global teardown');`,
    'auth.setup.js':`const { test } = require('@playwright/test'); test('auth', () => {});`,
    'a.test.js':`const { test } = require('@playwright/test'); test('one', () => console.log('inside'));`,
  }, async client => {
    assert.equal(normalized(await call(client, 'test_run', {projects:['main']})), `[WebServer] server out
[err] [WebServer] server ready
global setup

Running 2 tests using 1 worker
  ✓  1 [id=<ID>] [project=setup] › auth.setup.js:1:47 › auth (XXms)
inside
  ✓  2 [id=<ID>] [project=main] › a.test.js:1:47 › one (XXms)
  2 passed (XXms)
[err] global teardown`);
  });
});

test('a cancelled run does not block the next one', {timeout:45000}, async () => {
  await withClient({
    'slow.test.ts':spec(`test('slow', async () => { await new Promise(f => setTimeout(f, 60000)); });`),
    'fast.test.ts':spec(`test('fast', () => {});`),
  }, async client => {
    const controller = new AbortController();
    const slow = client.callTool({name:'test_run', arguments:{locations:['slow.test.ts']}}, undefined, {signal:controller.signal});
    const aborted = assert.rejects(slow);
    await new Promise(resolve => setTimeout(resolve, 1500));
    controller.abort();
    const started = Date.now();
    assert.match(text(await call(client, 'test_run', {locations:['fast.test.ts']})), /1 passed/);
    assert.ok(Date.now() - started < 15000);
    await aborted;
  });
});

test('seed file lookup', {timeout:60000}, async () => {
  await withClient({
    'playwright.config.js':`module.exports = { projects: [{ name: 'one', testDir: './one' }, { name: 'two', testDir: './two', dependencies: ['one'] }] };`,
  }, async (client, dir) => {
    assert.deepEqual(await call(client, 'planner_setup_page', {seedFile:'missing.spec.ts'}),
      {content:[{type:'text', text:'Error: seed test not found.'}], isError:true});
    const response = await call(client, 'planner_setup_page', {});
    assert.equal(response.isError, false, text(response));
    assert.match(text(response), /### Paused at end of test\. ready for interaction/);
    assert.ok(existsSync(join(dir, 'two/seed.spec.ts')));
    assert.ok(!existsSync(join(dir, 'one/seed.spec.ts')));
  });
  await withClient({'tests/seed.test.ts':button, 'playwright.config.js':`module.exports = { testDir: './tests' };`}, async client => {
    for (const seedFile of ['seed.test.ts', 'tests/seed.test.ts'])
      assert.match(text(await call(client, 'planner_setup_page', {seedFile})), /button "Submit" \[ref=e2\]/);
  });
});

test('planner_setup_page reports load errors', {timeout:30000}, async () => {
  await withClient({'seed.test.ts':`throw new Error('loading error');`}, async client => {
    const response = await call(client, 'planner_setup_page', {seedFile:'seed.test.ts'});
    assert.equal(response.isError, true);
    assert.match(text(response), /Error: loading error/);
  });
});

test('dependencies keep the pinned artifact directory names', {timeout:30000}, async () => {
  const record = name => spec(`test('${name}', async ({}, info) => { require('fs').writeFileSync(info.outputPath('done.txt'), ''); });`);
  await withClient({
    'playwright.config.ts':`module.exports = { projects: [{ name: 'setup', testMatch: /.*setup\\.ts/ }, { name: 'main', dependencies: ['setup'] }, { name: 'after', dependencies: ['main'] }] };`,
    'auth.setup.ts':record('auth'), 'seed.test.ts':record('template'),
  }, async (client, dir) => {
    await call(client, 'planner_setup_page', {seedFile:'seed.test.ts', project:'main'});
    assert.ok(existsSync(join(dir, 'test-results/auth.setup.ts-auth-setup/done.txt')));
    assert.ok(existsSync(join(dir, 'test-results/seed-template-main/done.txt')));
    assert.ok(!existsSync(join(dir, 'test-results/seed-template-after')));
  });
});

test('console lines, evaluation and uploads stay contained', {timeout:45000}, async () => {
  await withClient({'a.test.ts':spec(`test('fail', async ({ page }) => {
  await page.setContent('<input type="file">');
  await page.evaluate(() => {
    console.error('from page');
  });
  throw new Error('stop');
});`)}, async (client, dir) => {
    const [, id] = text(await call(client, 'test_list')).match(/\[id=([^\]]+)\]/);
    assert.match(text(await call(client, 'test_debug', {test:{id, title:'fail'}})), /- \[ERROR\] from page @ :2\n/);
    // Text that would break out of a Node-side compile must fail in the page.
    const escaped = await call(client, 'browser_evaluate',
      {function:`1); require('fs').writeFileSync(${JSON.stringify(join(dir, 'escaped'))}, ''); (() => 1`, intent:'escape'});
    assert.equal(escaped.isError, true, text(escaped));
    assert.ok(!existsSync(join(dir, 'escaped')));
    const upload = await call(client, 'browser_file_upload', {target:'input', paths:['/etc/hostname'], intent:'upload'});
    assert.match(text(upload), /inside the workspace/);
  });
});

test('generator_setup_page, browser tools, log and write', {timeout:45000}, async () => {
  await withClient({'a.test.ts':button}, async (client, dir) => {
    assert.equal((await call(client, 'generator_read_log')).isError, true);
    const response = await call(client, 'generator_setup_page', {plan:'My plan', seedFile:'a.test.ts'});
    assert.match(text(response), /- Page URL: about:blank\n- Page Title:\n- Page Snapshot:\n```yaml\n- button "Submit" \[ref=e2\]\n```/);
    const clicked = text(await call(client, 'browser_click', {target:'e2', intent:'Press submit'}));
    assert.ok(clicked.includes("await page.getByRole('button', { name: 'Submit' }).click();"), clicked);
    const [, file] = clicked.match(/\[Snapshot\]\(([^)]+)\)/);
    assert.match(readFileSync(join(dir, file), 'utf8'), /button "Submit"/);
    const log = text(await call(client, 'generator_read_log'));
    assert.match(log, /# Seed file: a\.test\.ts/);
    assert.match(log, /### Press submit\n```ts\nawait page\.getByRole/);
    assert.equal((await call(client, 'generator_write_test', {fileName:'../escape.ts', code:'x'})).isError, true);
    assert.match(text(await call(client, 'generator_write_test', {fileName:'b.test.ts', code:'// generated'})), /Test written to b\.test\.ts/);
    assert.equal(readFileSync(join(dir, 'b.test.ts'), 'utf8'), '// generated');
  });
});

test('test_debug pauses on errors and serves the live page', {timeout:60000}, async () => {
  const dir = project({});
  const {client} = await connectTestMcp({cwd:dir});
  try {
    const startClient = async () => ({client});
    const {id} = await prepareDebugTest(async files => write(dir, files), startClient);
    const response = await call(client, 'test_debug', {test:{id, title:'fail'}});
    assert.equal(response.isError, false, text(response));
    assert.match(text(response), /### Paused on error:\nError: expect\(locator\)\.toBeVisible\(\) failed/);
    assert.match(text(await call(client, 'browser_snapshot')), /- button "Submit" \[ref=e2\]/);
    assert.match(text(await call(client, 'browser_evaluate', {function:'() => 21+21', intent:'sum'})), /### Result\n42\n/);
    assert.match(text(await call(client, 'browser_evaluate', {function:'element => element.textContent', target:'e2', intent:'text'})), /"Submit"/);
    assert.match(text(await call(client, 'browser_generate_locator', {target:'e2'})), /getByRole\('button', \{ name: 'Submit' \}\)/);
    assert.match(text(await call(client, 'test_run', {locations:['a.test.ts']})), /1\) \[id=[^\]]+\] a\.test\.ts:3:7 › fail/);
    assert.equal((await call(client, 'browser_snapshot')).isError, true);
  } finally { await client.close(); }
});

test('closing the client finishes a paused run', {timeout:45000}, async () => {
  const dir = project({
    'playwright.config.js':`module.exports = { globalTeardown: 'teardown.js' };`,
    'teardown.js':`module.exports = () => require('fs').writeFileSync(__dirname + '/global.txt', 'done');`,
    'a.test.ts':`import path from 'path';
import fs from 'fs';
import { test as base } from '@playwright/test';
const test = base.extend<{}, { resource: void }>({
  resource: [async ({}, use) => { await use(); fs.writeFileSync(path.join(__dirname, 'worker.txt'), 'done'); }, { scope: 'worker', auto: true }],
});
test('seed', async ({ page }) => {});
`,
  });
  const {client} = await connectTestMcp({cwd:dir});
  try {
    assert.match(text(await call(client, 'planner_setup_page', {seedFile:'a.test.ts'})), /Paused at end of test/);
    assert.ok(!existsSync(join(dir, 'worker.txt')));
  } finally { await client.close(); }
  assert.ok(existsSync(join(dir, 'worker.txt')), 'worker fixture teardown');
  assert.ok(existsSync(join(dir, 'global.txt')), 'global teardown');
});
