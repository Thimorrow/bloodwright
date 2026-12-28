import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { crashNavigation } from './reference-mcp-crash.mjs';
import { initializePage } from './reference-mcp-init.mjs';
import { tools } from './reference-mcp-library.mjs';
import { resolveConfig } from './reference-mcp-config.mjs';

test('init-page treats strings as data and rejects other host operations', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'blood-init-'));
  t.after(() => rmSync(cwd, {force:true, recursive:true}));
  const file = join(cwd, 'hook.ts');
  const contents = [];
  const page = {setContent:value => contents.push(value)};
  const apply = statement => {
    writeFileSync(file, 'export default async ({page}) => { ' + statement + ' };');
    return initializePage(page, [file]);
  };
  await apply("await page.setContent('document.title = 1');");
  await assert.rejects(apply('await page.setContent(process.cwd());'), /Unsupported/);
  await assert.rejects(apply("await page.goto('about:blank');"), /Unsupported/);
  assert.deepEqual(contents, ['document.title = 1']);
  assert.throws(() => resolveConfig({config:{browser:{contextOptions:{recordVideo:{dir:'..'}}}}},
    {cwd, origin:'http://localhost:5000'}), /outside/);
});

test('crash parser rejects additional actions, other targets and nonempty handlers', () => {
  const input = "async page => { await Promise.all([page.waitForEvent('crash'), page.goto('chrome://crash').catch(() => {})]); }";
  assert.deepEqual(crashNavigation(input), {newPage:false, url:'chrome://crash'});
  for (const invalid of [input.replace('await', 'other(); await'), input.replace('chrome://crash', 'about:blank'),
    input.replace('=> {}', '=> { other(); }'), input.replace('page.goto', 'other.goto')])
    assert.throws(() => crashNavigation(invalid), /Unsupported/);
});

test('library connection exchanges SDK requests with the Blood driver', {skip:!process.env.CHROMIUM}, async t => {
  const require = createRequire(new URL('./reference-deps/package.json', import.meta.url));
  const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport} = require('@modelcontextprotocol/sdk/inMemory.js');
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({name:'fixture', version:'1'});
  const server = await tools.createConnection();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  assert.ok((await client.listTools()).tools.some(tool => tool.name === 'browser_snapshot'));
  const snapshot = await client.callTool({name:'browser_snapshot', arguments:{}});
  assert.match(snapshot.content[0].text, /### Snapshot/);
});

test('page action interpreter keeps argument text as data and rejects non-local operations', async t => {
  const {pageActions} = await import('./reference-page-actions.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'blood-page-actions-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const calls = [];
  const page = {
    on() {},
    url:() => 'http://localhost:1234/',
    getByRole(role, options) { return {click:async () => calls.push([role, options.name])}; },
    evaluate() { throw Error('unexpected browser evaluation'); },
  };
  const editor = pageActions(page, dir, 'http://localhost:1234');
  const label = 'Save "draft" (2)';
  const {Result} = await editor.execute({code:'async p => { await p.getByRole("button", {name:' + JSON.stringify(label) + '}).click(); return 17; }'});
  assert.equal(Result, '17');
  assert.deepEqual(calls, [['button', label]]);
  for (const code of [
    'p => p.goto("https://example.invalid/")', 'p => process.cwd()', 'p => import("fs")',
    'p => p.evaluate(() => fetch("//example.invalid/"))', 'p => p.unknown()',
  ]) await assert.rejects(editor.execute({code}), /Unsupported|not defined/);
  await assert.rejects(editor.execute({filename:'../outside.js'}), /Unsupported/);
});
