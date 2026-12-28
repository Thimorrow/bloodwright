// Minimal stdio client for reference-test-mcp.mjs, shared by its regression
// tests and the `mcpServerType: 'test-mcp'` branch of the reference fixtures.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const server = fileURLToPath(new URL('./reference-test-mcp.mjs', import.meta.url));
const root = fileURLToPath(new URL('../', import.meta.url));

export async function connectTestMcp({cwd, args = [], roots, clientName = 'test'}) {
  const env = {PATH:process.env.PATH, HOME:cwd, TMPDIR:process.env.TMPDIR ?? '/tmp',
    BLOOD_DRIVER:root + 'form-test'};
  for (const key of ['CHROMIUM', 'FIREFOX', 'WEBKIT']) if (process.env[key]) env[key] = process.env[key];
  const child = spawn(process.execPath, [server, ...args], {cwd, env, stdio:'pipe'});
  let sequence = 0, stderr = '', failure;
  const pending = new Map();
  const fail = error => {
    failure ??= error;
    for (const {reject} of pending.values()) reject(failure);
    pending.clear();
  };
  child.stderr.setEncoding('utf8').on('data', data => stderr = (stderr + data).slice(-65536));
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    if (pending.size || !child.stdin.writableEnded || code !== 0)
      fail(Error('test-mcp server exited (' + (signal ?? code) + '): ' + stderr));
    resolve();
  }));
  const send = message => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...message}) + '\n');
  createInterface({input:child.stdout}).on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.method === 'roots/list') return send({id:message.id, result:{roots:roots ?? []}});
      const request = pending.get(message.id);
      if (message.jsonrpc !== '2.0' || !request) throw Error('Unexpected MCP response: ' + line.slice(0, 512));
      pending.delete(message.id);
      if (message.error) request.reject(Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    } catch (error) { fail(error); }
  });

  async function rpc(method, params = {}, {signal} = {}) {
    if (failure) throw failure;
    signal?.throwIfAborted();
    const id = ++sequence;
    const timer = setTimeout(() => fail(Error('MCP timeout: ' + method)), 40000);
    let abort;
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject});
        abort = () => {
          pending.delete(id);
          send({method:'notifications/cancelled', params:{requestId:id}});
          reject(signal.reason);
        };
        signal?.addEventListener('abort', abort, {once:true});
        send({method, params, id});
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  }

  const client = {
    ping:() => rpc('ping'),
    listTools:params => rpc('tools/list', params),
    callTool:(params, _schema, options) => rpc('tools/call', params, options),
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      try { await closed; } finally { clearTimeout(timer); }
      if (failure) throw failure;
    },
  };
  const result = await rpc('initialize', {protocolVersion:'2025-11-25', capabilities:roots ? {roots:{}} : {},
    clientInfo:{name:clientName, version:'1.0.0'}});
  if (result.serverInfo?.name !== 'playwright-blood') throw Error('Expected the Blood test-mcp server');
  send({method:'notifications/initialized'});
  await client.ping();
  return {client, stderr:() => stderr, child};
}

// The upstream fixtures' helper for test_debug specs.
export async function prepareDebugTest(writeFiles, startClient, testFile, clientArgs) {
  await writeFiles({'a.test.ts':testFile || `
      import { test, expect } from '@playwright/test';
      test('fail', async ({ page }) => {
        await page.setContent('<button>Submit</button>');
        await expect(page.getByRole('button', { name: 'Missing' })).toBeVisible({ timeout: 1000 });
      });
    `});
  const {client} = await startClient(clientArgs);
  const list = await client.callTool({name:'test_list'});
  const [, id] = list.content[0].text.match(/\[id=([^\]]+)\]/);
  return {client, id};
}
