import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { chromium, firefox, webkit, errors } from '../index.js';

const options = name => ({skip:!process.env[name.toUpperCase()], timeout:30000});
const args = ['--enable-features=WebMCP'];

async function open(t, body, launch = {args}) {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(request.url === '/' ? body : '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const browser = await chromium.launch(launch);
  t.after(() => browser.close());
  const page = await browser.newPage();
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  await page.goto(url);
  return {page, url};
}

const tools = `<script>
  window.calls = [];
  const register = (name, execute, more) => document.modelContext.registerTool({name, description:name, execute, ...more});
  register('echo', async input => { calls.push(input); return {input}; }, {annotations:{readOnlyHint:true, untrustedContentHint:true}});
  register('stuck', () => new Promise(resolve => { calls.push('stuck'); window.release = resolve; }));
</script>`;

test('WebMCP lists tools without running them and passes input as data', options('chromium'), async t => {
  const {page} = await open(t, tools);
  assert.equal(page.webmcp, page.mainFrame().webmcp);
  const listed = await page.webmcp.tools();
  assert.deepEqual(listed.find(tool => tool.name === 'echo').annotations, {readOnly:true, untrustedContent:true});
  await assert.rejects(page.webmcp.callTool('"); calls.push("x'), /No WebMCP tool named .*Available tools: /);
  assert.deepEqual(await page.evaluate(() => calls), []);
  const input = {text:'"}); calls.push("injected"); ({"', nested:[1, null, {a:true}]};
  assert.deepEqual(await page.webmcp.callTool('echo', input), {input});
  assert.deepEqual(await page.evaluate(() => calls), [input]);
  await assert.rejects(page.webmcp.callTool(1), /name: expected string/);
  await assert.rejects(page.webmcp.tools({timeout:-1}), /non-negative timeout/);
});

test('A WebMCP timeout releases the page and its pending evaluation', options('chromium'), async t => {
  const {page} = await open(t, tools);
  page.setDefaultTimeout(300);
  await assert.rejects(page.webmcp.callTool('stuck'), error => error instanceof errors.TimeoutError && /300ms/.test(error.message));
  assert.deepEqual(await page.evaluate(() => calls), ['stuck']);
  assert.deepEqual(await page.webmcp.callTool('echo', {a:1}), {input:{a:1}});
  // Nothing may keep polling the driver for the abandoned call.
  await page.waitForTimeout(100);
  const send = page._driver.send, sent = [];
  page._driver.send = function(method, ...rest) { sent.push(method); return send.call(this, method, ...rest); };
  await new Promise(resolve => setTimeout(resolve, 200));
  page._driver.send = send;
  assert.ok(!sent.includes('handle.poll'), sent.join());
});

test('Navigation and closing end a running WebMCP call', options('chromium'), async t => {
  const {page, url} = await open(t, tools);
  const started = () => page.waitForFunction(() => calls.includes('stuck'));
  let call = assert.rejects(page.webmcp.callTool('stuck', {}, {timeout:10000}), error => !(error instanceof errors.TimeoutError));
  await started();
  await page.goto(url + 'empty');
  await call;
  assert.deepEqual(await page.webmcp.tools(), []);
  await page.goto(url);
  call = assert.rejects(page.webmcp.callTool('stuck', {}, {timeout:10000}), /closed/);
  await started();
  await page.close();
  await call;
});

test('WebMCP requires the Chromium launch argument', options('chromium'), async t => {
  const {page} = await open(t, '', {});
  await assert.rejects(page.webmcp.tools(), /WebMCP is not enabled.*--enable-features=WebMCP/);
  await assert.rejects(page.webmcp.callTool('echo'), /WebMCP is not enabled/);
});

for (const [name, type, message] of [['firefox', firefox, /not enabled.*dom\.modelcontext\.enabled/], ['webkit', webkit, /not supported in WebKit/]]) {
  test('WebMCP is rejected in ' + name, options(name), async t => {
    const browser = await type.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await assert.rejects(page.webmcp.tools(), message);
    await assert.rejects(page.webmcp.callTool('echo'), message);
  });
}
