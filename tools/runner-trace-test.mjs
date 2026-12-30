// Diagnose failed tests from their trace alone. The project, its server and the
// test process are gone before the trace is opened.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ZipArchive, ZipWriter } from '../client/har-zip.js';

const engines = process.env.BLOOD_TRACE_ENGINES?.split(',') ??
  ['chromium','firefox','webkit'].filter(name => process.env[name.toUpperCase()]);
assert.ok(engines.length, 'No browser found, load tools/engines.sh first');
const root = mkdtempSync(join(tmpdir(), 'blood offline trace '));
const project = join(root,'project'), away = join(root,'elsewhere');
const cli = resolve('client/cli/main.js');
function trace(...args) {
  const result = spawnSync(process.execPath, [cli,'trace',...args], {cwd:away, encoding:'utf8', timeout:30000});
  assert.ifError(result.error);
  return {status:result.status, text:result.stdout + result.stderr};
}
const json = (...args) => JSON.parse(trace(...args,'--json').text);

try {
  mkdirSync(project);
  mkdirSync(away);
  writeFileSync(join(project,'playwright.config.mjs'), `export default {workers:1, timeout:15000, use:{trace:'on'},
    projects:${JSON.stringify(engines.map(name => ({name, use:{browserName:name}})))}};`);
  writeFileSync(join(project,'shop.spec.ts'), `
    import { createServer, type Server } from 'node:http';
    import { test, expect } from '@playwright/test';
    let server: Server, base: string;
    test.beforeAll(async () => {
      server = createServer((request, response) => {
        if (request.url === '/slow.css') setTimeout(() => response.end(''), 400);
        else if (request.url === '/never.css') return;
        else if (request.url === '/plain') response.end('plain');
        else if (request.url === '/background') response.end('from another page');
        else if (request.url === '/order') response.writeHead(500, {'content-type':'application/json'}).end('{"error":"sold out"}');
        else response.writeHead(200, {'content-type':'text/html'}).end(
          '<link rel="stylesheet" href="' + (request.url === '/stuck' ? '/never.css' : '/slow.css') + '"><h1>Shop</h1><button>Order</button><p>open</p>' +
          '<script>document.querySelector("button").onclick = async () => {' +
          'const reply = await fetch("/order", {method:"POST", body:"tea"});' +
          'console.error("order failed"); setTimeout(() => { throw new TypeError("no stock") }); document.querySelector("p").textContent = (await reply.json()).error; }</script>');
      });
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      base = 'http://127.0.0.1:' + (server.address() as any).port;
    });
    test.afterAll(() => { server.closeAllConnections(); server.close(); });
    test('order', async ({ page, context }, info) => {
      await page.goto(base);
      // This response arrives while the first page is in use.
      const other = await context.newPage();
      await other.goto(base + '/plain');
      await other.evaluate(() => { setTimeout(() => fetch('/background'), 200); });
      await info.attach('note', { body: 'customer Ada', contentType: 'text/plain' });
      await page.getByRole('button').click();
      await expect(page.locator('p')).toHaveText('ordered', { timeout: 1000 }); // failing line
    });
    test('stuck', async ({ page }) => { await page.goto(base + '/stuck', { timeout: 700 }); });
  `);
  const failingLine = readFileSync(join(project,'shop.spec.ts'),'utf8').split('\n').findIndex(line => line.includes('// failing line')) + 1;
  const run = spawnSync(process.execPath, ['client/project-cli.mjs',project,'--json'], {encoding:'utf8', timeout:120000});
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stderr + run.stdout);
  const {specs} = JSON.parse(run.stdout);
  assert.equal(specs.length, engines.length * 2, run.stdout);
  const archives = specs.map(({title, attempts, project:browser}, index) => {
    const file = join(away, index + '.zip');
    copyFileSync(attempts[0].attachments.find(item => item.name === 'trace').path, file);
    return {title, browser, file};
  });
  rmSync(project, {recursive:true});

  for (const {title, browser, file} of archives) {
    const opened = trace('open', file).text;
    assert.match(opened, new RegExp('Platform: +' + process.platform));
    // Test steps and browser actions share one time axis.
    assert.match(opened, /Duration: +[\d.]+m?s\n/);
    assert.doesNotMatch(opened, /incomplete/);
    const actions = json('actions');
    const goto = actions.find(action => action.title.startsWith('Navigate'));
    if (title === 'stuck') {
      assert.ok(goto.duration >= 600 && goto.status === 'failed', JSON.stringify(goto));
      assert.match(goto.error, /Timeout 700ms exceeded/);
      continue;
    }
    assert.ok(goto.duration >= 350 && goto.status === 'passed', JSON.stringify(goto));
    for (const action of actions) assert.ok(action.startTime >= 0 && action.startTime < 60000, JSON.stringify(action));
    const failed = actions.filter(action => action.status === 'failed');
    assert.equal(failed.length, 1, JSON.stringify(actions));
    assert.equal(failed[0].error, 'Expect failed');
    assert.match(trace('action', String(failed[0].ordinal)).text, new RegExp('Source\\n +shop\\.spec\\.ts:' + failingLine + ':'));
    const errors = trace('errors').text;
    assert.match(errors, new RegExp('at shop\\.spec\\.ts:' + failingLine + ':'));
    assert.match(errors, /Expected: "ordered"\n +Received: "sold out"/);
    assert.match(trace('console').text, /order failed/);
    if (browser !== 'webkit') assert.match(trace('errors','--json').text, /"type": "pageError",\n +"message": "no stock"/);
    // DOM snapshots exist only in Chromium so far. The other browsers have screenshots.
    if (browser !== 'chromium') assert.equal(trace('screenshot', String(failed[0].ordinal)).status, 0);
    else assert.match(trace('snapshot', String(failed[0].ordinal), '--phase', 'after').text, /sold out/);
    const requests = trace('requests').text;
    const order = requests.split('\n').find(line => /POST +500/.test(line));
    assert.ok(order, requests);
    const details = trace('request', order.trim().split('.')[0]).text;
    const body = details.match(/Response body\n +(.+)/)?.[1];
    assert.ok(body, details);
    assert.equal(readFileSync(join(away, body.trim()),'utf8'), '{"error":"sold out"}');
    const background = requests.split('\n').find(line => / background /.test(line));
    const other = trace('request', background.trim().split('.')[0]).text.match(/Response body\n +(.+)/)?.[1];
    assert.equal(readFileSync(join(away, other.trim()),'utf8'), 'from another page', browser);
    assert.match(trace('attachments').text, /note/);
    assert.equal(trace('attachment','1').status, 0);
    assert.equal(readFileSync(join(away,'.playwright-cli/note'),'utf8'), 'customer Ada');
  }

  // A crash or a full disk can cut a trace anywhere.
  const complete = archives.find(({title}) => title === 'order').file;
  const source = await ZipArchive.open(complete);
  const zip = new ZipWriter();
  for (const name of source.names()) {
    const data = await source.read(name, 1 << 28);
    await zip.add(name, name === 'trace.trace' ? data.subarray(0, data.lastIndexOf('"type":"after"') + 20) : data);
  }
  writeFileSync(join(away,'cut.zip'), Buffer.concat([...zip.output()]));
  assert.match(trace('open','cut.zip').text, /Warning: +the trace is incomplete, 1 unreadable line was skipped/);
  assert.equal(json('actions').find(action => action.title.startsWith('Expect')).duration, null);

  writeFileSync(join(away,'broken.zip'), readFileSync(complete).subarray(0, 5000));
  assert.match(trace('open','broken.zip').text, /Invalid ZIP archive/);
  assert.equal(existsSync(join(away,'.playwright-cli/trace')), false);
  assert.match(trace('summary').text, /No trace opened/);
  console.log('Offline trace diagnosis passed in ' + engines.join(', '));
} finally { rmSync(root, {recursive:true, force:true}); }
