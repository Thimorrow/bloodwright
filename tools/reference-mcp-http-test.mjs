// Synthetic regression tests for Bloodwright's Streamable HTTP (/mcp) and SSE (/sse, /messages)
// MCP transport server backed by real `form-test` on Chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcpHttpServer } from './reference-mcp-http.mjs';

const SERVER_SCRIPT = fileURLToPath(new URL('./reference-mcp-http.mjs', import.meta.url));
const DRIVER_PATH = process.env.BLOOD_MCP_DRIVER || fileURLToPath(new URL('../form-test', import.meta.url));

function formatLog(stderr) {
  const entries = Object.create(null);
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('pw:mcp:test')) continue;
    const msg = line.replace(/^pw:mcp:test\s+/, '');
    entries[msg] = (entries[msg] ?? 0) + 1;
  }
  return { ...entries };
}

async function pollUntil(fn, timeoutMs = 10000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() < deadline) {
    lastValue = await fn();
    if (lastValue) return lastValue;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return lastValue;
}

async function createFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/hello') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Hello Title</title><body>Hello, world!</body>');
      return;
    }
    if (req.url === '/second') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<title>Second Page</title><body>Second body</body>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    hello: `http://127.0.0.1:${port}/hello`,
    second: `http://127.0.0.1:${port}/second`,
    close: () => new Promise(r => server.close(r)),
  };
}

function makeTempDir(prefix = 'bw-http-test-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

function spawnHttpServer({ args = [], cwd, env = {} }) {
  const child = spawn(process.execPath, [SERVER_SCRIPT, '--port=0', ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      FONTCONFIG_FILE: process.env.FONTCONFIG_FILE,
      HOME: cwd,
      TMPDIR: cwd,
      DEBUG: 'pw:mcp:test',
      DEBUG_COLORS: '0',
      DEBUG_HIDE_DATE: '1',
      BLOOD_MCP_DRIVER: DRIVER_PATH,
      ...(process.env.CHROMIUM ? { CHROMIUM: process.env.CHROMIUM } : {}),
      ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}),
      ...env,
    },
    stdio: 'pipe',
  });
  let stderr = '';
  const urlPromise = new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error(`Server did not start in time: ${stderr}`)), 10000);
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr += chunk;
      const m = stderr.match(/Listening on (http:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        res(new URL(m[1]));
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      rej(new Error(`Server exited early (${code}): ${stderr}`));
    });
  });
  const exited = new Promise(r => child.once('exit', (code, signal) => r({ code, signal })));
  return {
    child,
    urlPromise,
    stderr: () => stderr,
    exited,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([exited, new Promise(r => setTimeout(() => { child.kill('SIGKILL'); r(); }, 4000))]);
    },
  };
}

function requestWithHost(url, host) {
  return new Promise((res, rej) => {
    const req = http.request(url, { method: 'GET', setHost: false, headers: host ? { host } : {} }, response => {
      let text = '';
      response.on('data', c => text += c);
      response.on('end', () => res({ status: response.statusCode, text }));
    });
    req.on('error', rej);
    req.end();
  });
}

async function createStreamableClient(endpoint) {
  let seq = 0;
  let sessionId;
  const post = async (msg, overrideSessionId) => {
    const sid = overrideSessionId === undefined ? sessionId : overrideSessionId;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sid ? { 'mcp-session-id': sid } : {}),
      },
      body: JSON.stringify(msg),
    });
    const text = await res.text();
    const isJson = (res.headers.get('content-type') ?? '').includes('application/json');
    return { status: res.status, headers: res.headers, text, json: isJson && text ? JSON.parse(text) : undefined };
  };
  const init = async (capabilities = {}, name = 'synthetic-test') => {
    const reply = await post({
      jsonrpc: '2.0',
      id: ++seq,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities, clientInfo: { name, version: '1.0.0' } },
    });
    assert.equal(reply.status, 200);
    sessionId = reply.headers.get('mcp-session-id');
    assert.ok(sessionId, 'expected mcp-session-id header');
    const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(note.status, 202);
    return reply.json.result;
  };
  const rpc = async (method, params = {}) => {
    const reply = await post({ jsonrpc: '2.0', id: ++seq, method, params });
    assert.equal(reply.status, 200);
    if (reply.json?.error) throw new Error(`RPC error: ${JSON.stringify(reply.json.error)}`);
    return reply.json.result;
  };
  const del = async () => {
    const res = await fetch(endpoint, {
      method: 'DELETE',
      headers: sessionId ? { 'mcp-session-id': sessionId } : {},
    });
    return res.status;
  };
  const openEventStream = async (onServerMessage) => {
    const ctrl = new AbortController();
    const res = await fetch(endpoint, {
      method: 'GET',
      headers: { accept: 'text/event-stream', 'mcp-session-id': sessionId },
      signal: ctrl.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = block.split('\n').find(l => l.startsWith('data: '));
            if (dataLine) await onServerMessage(JSON.parse(dataLine.slice(6)));
          }
        }
      } catch {}
    })();
    return {
      close: () => ctrl.abort(),
      done: pump,
    };
  };
  return {
    get sessionId() { return sessionId; },
    init,
    post,
    rpc,
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    deleteSession: del,
    openEventStream,
  };
}

async function createSseClient(sseUrl) {
  const ctrl = new AbortController();
  const res = await fetch(sseUrl, {
    method: 'GET',
    headers: { accept: 'text/event-stream' },
    signal: ctrl.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let endpointUrl;
  let resolveEndpoint;
  const endpointReady = new Promise(r => { resolveEndpoint = r; });
  const pending = new Map();
  let seq = 0;

  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data = line.slice(6);
          }
          if (event === 'endpoint') {
            endpointUrl = new URL(data, sseUrl);
            resolveEndpoint(endpointUrl);
          } else if (event === 'message' && data) {
            const msg = JSON.parse(data);
            const p = pending.get(msg.id);
            if (p) {
              pending.delete(msg.id);
              if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
              else p.resolve(msg.result);
            }
          }
        }
      }
    } catch {}
    for (const { reject } of pending.values()) reject(new Error('SSE stream closed'));
    pending.clear();
  })();

  await endpointReady;
  const postTo = async (target, msg) => {
    const r = await fetch(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(msg),
    });
    assert.equal(r.status, 202);
  };
  const rpc = async (method, params = {}, customPath) => {
    const id = ++seq;
    const target = customPath ? new URL(customPath + endpointUrl.search, sseUrl) : endpointUrl;
    const promise = new Promise((resP, rejP) => pending.set(id, { resolve: resP, reject: rejP }));
    await postTo(target, { jsonrpc: '2.0', id, method, params });
    return promise;
  };
  return {
    endpointUrl,
    init: () => rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'sse-test', version: '1.0.0' } })
      .then(r => postTo(endpointUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }).then(() => r)),
    rpc,
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    close: async () => {
      ctrl.abort();
      await pump;
    },
  };
}

test('Streamable HTTP /mcp: initialize, listTools, callTool, delete session', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const client = await createStreamableClient(new URL('/mcp', url));
    const init = await client.init();
    assert.equal(init.serverInfo.name, 'playwright-blood');

    const tools = await client.rpc('tools/list');
    assert.ok(tools.tools.some(t => t.name === 'browser_navigate'));
    assert.ok(tools.tools.some(t => t.name === 'browser_snapshot'));

    const nav = await client.callTool('browser_navigate', { url: fixture.hello });
    assert.ok(!nav.isError, nav.content?.[0]?.text);
    assert.match(nav.content[0].text, /Hello Title/);
    const snap = await client.callTool('browser_snapshot');
    assert.match(snap.content[0].text, /Hello, world!/);

    const status = await client.deleteSession();
    assert.equal(status, 200);

    const afterDelete = await client.post({ jsonrpc: '2.0', id: 99, method: 'ping' });
    assert.equal(afterDelete.status, 404);

    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 1, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create http session': 1,
      'delete http session': 1,
      'create browser (isolated)': 1,
      'create context': 1,
      'close context': 1,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Streamable HTTP: --config server.port and default / path', async () => {
  const dir = makeTempDir();
  const configFile = join(dir, 'config.json');
  writeFileSync(configFile, JSON.stringify({ server: { port: 0 } }));
  const server = await startMcpHttpServer({
    args: [`--config=${configFile}`],
    cwd: dir,
    driverPath: DRIVER_PATH,
    env: { ...process.env, DEBUG: '' },
  });
  try {
    const client = await createStreamableClient(new URL('/', server.url));
    await client.init();
    const pong = await client.rpc('ping');
    assert.deepEqual(pong, {});
    assert.equal(await client.deleteSession(), 200);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Streamable HTTP: roots/list over GET SSE stream and heartbeat timeout rules', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir, env: { PLAYWRIGHT_MCP_PING_TIMEOUT_MS: '400' } });
  try {
    const url = await srv.urlPromise;

    // 1. POST-only client without GET stream must NOT be reaped.
    const postOnly = await createStreamableClient(new URL('/mcp', url));
    await postOnly.init();
    await postOnly.callTool('browser_navigate', { url: fixture.hello });
    await new Promise(r => setTimeout(r, 800));
    const snap = await postOnly.callTool('browser_snapshot');
    assert.match(snap.content[0].text, /Hello, world!/);
    assert.equal(formatLog(srv.stderr())['delete http session'], undefined);
    await postOnly.deleteSession();

    // 2. Client with GET stream receives roots/list and gets reaped when ping is unanswered.
    const client = await createStreamableClient(new URL('/mcp', url));
    await client.init({ roots: {} });
    const receivedMethods = [];
    const stream = await client.openEventStream(async msg => {
      receivedMethods.push(msg.method);
      if (msg.method === 'roots/list') {
        await client.post({ jsonrpc: '2.0', id: msg.id, result: { roots: [{ name: 'test', uri: 'file:///tmp/' }] } });
      }
      // Deliberately do NOT answer 'ping'.
    });
    await client.callTool('browser_navigate', { url: fixture.hello }).catch(() => {});
    assert.ok(receivedMethods.includes('roots/list'), `expected roots/list, got ${receivedMethods}`);
    const reaped = await pollUntil(() => formatLog(srv.stderr())['delete http session'] === 2, 5000);
    assert.equal(reaped, true, `expected heartbeat reap, logs=${JSON.stringify(formatLog(srv.stderr()))}`);
    stream.close();
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSE /sse and /messages: connect, post, callTool, close', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const sse = await createSseClient(new URL('/sse', url));
    const init = await sse.init();
    assert.equal(init.serverInfo.name, 'playwright-blood');

    // Verify POST /messages?sessionId=... works as well as /sse?sessionId=...
    const pong = await sse.rpc('ping', {}, '/messages');
    assert.deepEqual(pong, {});

    const nav = await sse.callTool('browser_navigate', { url: fixture.hello });
    assert.ok(!nav.isError, nav.content?.[0]?.text);
    assert.match(nav.content[0].text, /Hello Title/);
    const snap = await sse.callTool('browser_snapshot');
    assert.match(snap.content[0].text, /Hello, world!/);

    await sse.close();
    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 1, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create SSE session': 1,
      'delete SSE session': 1,
      'create browser (isolated)': 1,
      'create context': 1,
      'close context': 1,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--allowed-hosts and DNS rebinding protection', async () => {
  const dir = makeTempDir();
  const s1 = await startMcpHttpServer({ args: ['--port=0'], cwd: dir, driverPath: DRIVER_PATH, env: { ...process.env, DEBUG: '' } });
  const s2 = await startMcpHttpServer({ args: ['--port=0', '--allowed-hosts=example.com'], cwd: dir, driverPath: DRIVER_PATH, env: { ...process.env, DEBUG: '' } });
  const s3 = await startMcpHttpServer({ args: ['--port=0', '--host=0.0.0.0'], cwd: dir, driverPath: DRIVER_PATH, env: { ...process.env, DEBUG: '' } });
  const s4 = await startMcpHttpServer({ args: ['--port=0', '--allowed-hosts=*'], cwd: dir, driverPath: DRIVER_PATH, env: { ...process.env, DEBUG: '' } });
  try {
    const evil = await requestWithHost(new URL(s1.url), `evil.com:${s1.port}`);
    assert.equal(evil.status, 403);
    assert.match(evil.text, /Access is only allowed at localhost/);

    const denied = await fetch(s2.url);
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /Access is only allowed at example\.com/);

    assert.equal((await fetch(`http://localhost:${s3.port}`)).status, 400);
    assert.equal((await fetch(`http://127.0.0.1:${s3.port}`)).status, 400);
    assert.equal((await requestWithHost(new URL(s3.url), undefined)).status, 400);
    const container = await requestWithHost(new URL(s3.url), `some-container:${s3.port}`);
    assert.equal(container.status, 403);

    const anyHost = await fetch(s4.url);
    assert.equal(anyHost.status, 400);
    assert.equal(await anyHost.text(), 'Invalid request');
  } finally {
    await Promise.all([s1.close(), s2.close(), s3.close(), s4.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/killkillkill performs graceful shutdown', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const client = await createStreamableClient(new URL('/mcp', url));
    await client.init();
    await client.callTool('browser_navigate', { url: fixture.hello });

    const killRes = await fetch(new URL('/killkillkill', url)).catch(() => undefined);
    if (killRes) assert.equal(killRes.status, 200);
    await srv.exited;
    assert.deepEqual(formatLog(srv.stderr()), {
      'create browser (isolated)': 1,
      'create context': 1,
      'create http session': 1,
      'gracefully closing 1': 1,
      'close context': 1,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--isolated multi-client and concurrent clients share one browser with separate localStorage', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const [c1, c2, c3] = await Promise.all([
      createStreamableClient(new URL('/mcp', url)),
      createStreamableClient(new URL('/mcp', url)),
      createStreamableClient(new URL('/mcp', url)),
    ]);
    await Promise.all([c1.init(), c2.init(), c3.init()]);
    await Promise.all([
      c1.callTool('browser_navigate', { url: fixture.hello }),
      c2.callTool('browser_navigate', { url: fixture.hello }),
      c3.callTool('browser_navigate', { url: fixture.hello }),
    ]);

    await c1.callTool('browser_evaluate', { function: '() => { localStorage.secret = "42"; }' });
    const c2Val = await c2.callTool('browser_evaluate', { function: '() => localStorage.secret' });
    assert.match(c2Val.content[0].text, /undefined/);
    const c1Val = await c1.callTool('browser_evaluate', { function: '() => localStorage.secret' });
    assert.match(c1Val.content[0].text, /"42"/);

    await c1.deleteSession();
    // c2 and c3 continue working after c1 terminates.
    const stillAlive = await c2.callTool('browser_snapshot');
    assert.match(stillAlive.content[0].text, /Hello, world!/);
    await c2.deleteSession();
    await c3.deleteSession();

    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 1, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create http session': 3,
      'delete http session': 3,
      'create browser (isolated)': 1,
      'create context': 3,
      'close context': 3,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--shared-browser-context shares tabs and refuses browser_close while multiple clients attached', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--shared-browser-context', '--user-data-dir=' + join(dir, 'profile')], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const c1 = await createStreamableClient(new URL('/mcp', url));
    const c2 = await createStreamableClient(new URL('/mcp', url));
    await c1.init({}, 'client1');
    await c2.init({}, 'client2');

    await c1.callTool('browser_navigate', { url: fixture.hello });
    const newTab = await c1.callTool('browser_tabs', { action: 'new', url: fixture.second });
    assert.match(newTab.content[0].text, /### Snapshot\n\[Snapshot\]\(\.playwright-mcp\/page-/);

    const tabs = await c2.callTool('browser_tabs', { action: 'list' });
    assert.match(tabs.content[0].text, /Hello Title/);
    assert.match(tabs.content[0].text, /Second Page/);

    const refused = await c1.callTool('browser_close');
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Error: The browser context is shared between clients and cannot be closed\./);

    await c1.deleteSession();
    const afterC1 = await c2.callTool('browser_snapshot');
    assert.match(afterC1.content[0].text, /Second body/);

    await c2.deleteSession();
    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 1, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create browser (persistent)': 1,
      'create http session': 2,
      'delete http session': 2,
      'create context': 2,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared tabs keep the other client’s route when the latest owner disconnects', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--shared-browser-context', '--caps=network'], cwd: dir });
  try {
    const endpoint = new URL('/mcp', await srv.urlPromise);
    const first = await createStreamableClient(endpoint);
    const second = await createStreamableClient(endpoint);
    await first.init();
    await second.init();
    for (const [client, body] of [[first, 'First response'], [second, 'Second response']]) {
      const result = await client.callTool('browser_route', { pattern: '**/hello', body, contentType: 'text/html' });
      assert.match(result.content[0].text, /Route added/);
    }
    await first.callTool('browser_tabs', { action: 'new', url: fixture.hello });
    const snapshot = async () => (await first.callTool('browser_snapshot')).content[0].text;
    assert.match(await snapshot(), /Second response/);
    await second.deleteSession();
    await first.callTool('browser_tabs', { action: 'select', index: 0 });
    await first.callTool('browser_navigate', { url: fixture.hello });
    assert.match(await snapshot(), /First response/);
    await first.deleteSession();
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('persistent mode blocks second concurrent client', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--user-data-dir=' + join(dir, 'profile')], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const c1 = await createStreamableClient(new URL('/mcp', url));
    const c2 = await createStreamableClient(new URL('/mcp', url));
    await c1.init();
    await c2.init();

    const r1 = await c1.callTool('browser_navigate', { url: fixture.hello });
    assert.ok(!r1.isError, r1.content?.[0]?.text);
    const r2 = await c2.callTool('browser_navigate', { url: fixture.hello });
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /use --isolated to run multiple instances of the same browser/);

    await c1.deleteSession();
    await c2.deleteSession();
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--isolated missing --storage-state fails cleanly and recovers once created', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const statePath = join(dir, 'storage-state.json');
  const srv = spawnHttpServer({ args: ['--isolated', `--storage-state=${statePath}`], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const c = await createStreamableClient(new URL('/mcp', url));
    await c.init();

    const failRes = await c.callTool('browser_navigate', { url: fixture.hello });
    assert.equal(failRes.isError, true);

    writeFileSync(statePath, JSON.stringify({ origins: [] }));
    const okRes = await c.callTool('browser_navigate', { url: fixture.hello });
    assert.ok(!okRes.isError, okRes.content?.[0]?.text);
    assert.match(okRes.content[0].text, /Hello Title/);
    const snap = await c.callTool('browser_snapshot');
    assert.match(snap.content[0].text, /Hello, world!/);

    await c.deleteSession();
    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 2, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create http session': 1,
      'delete http session': 1,
      'create browser (isolated)': 2,
      'create context': 1,
      'close context': 1,
      'close browser': 2,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('heartbeat disabled when PLAYWRIGHT_MCP_PING_TIMEOUT_MS=0', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated'], cwd: dir, env: { PLAYWRIGHT_MCP_PING_TIMEOUT_MS: '0' } });
  try {
    const url = await srv.urlPromise;
    const client = await createStreamableClient(new URL('/mcp', url));
    await client.init();
    const stream = await client.openEventStream(() => {
      // Never answer any ping.
    });
    await client.callTool('browser_navigate', { url: fixture.hello });
    await new Promise(r => setTimeout(r, 700));
    const snap = await client.callTool('browser_snapshot');
    assert.match(snap.content[0].text, /Hello, world!/);
    assert.equal(formatLog(srv.stderr())['delete http session'], undefined);
    stream.close();
    await client.deleteSession();
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--isolated idle timeout closes only the idle client context', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({ args: ['--isolated', '--idle-timeout=600'], cwd: dir });
  try {
    const url = await srv.urlPromise;
    const c1 = await createStreamableClient(new URL('/mcp', url));
    await c1.init();
    await c1.callTool('browser_navigate', { url: fixture.hello });

    const c2 = await createStreamableClient(new URL('/mcp', url));
    await c2.init();
    const deadline = Date.now() + 1200;
    while (Date.now() < deadline) {
      await c2.callTool('browser_snapshot');
      await new Promise(r => setTimeout(r, 120));
    }
    assert.equal(formatLog(srv.stderr())['close context'], 1);
    assert.equal(formatLog(srv.stderr())['close browser'], undefined);

    const recovered = await c1.callTool('browser_navigate', { url: fixture.hello });
    assert.ok(!recovered.isError);
    await c1.deleteSession();
    await c2.deleteSession();
    await pollUntil(() => formatLog(srv.stderr())['close browser'] === 1, 8000);
    assert.deepEqual(formatLog(srv.stderr()), {
      'create browser (isolated)': 1,
      'create http session': 2,
      'delete http session': 2,
      'create context': 3,
      'close context': 3,
      'close browser': 1,
    });
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared inline routes retain other owners across tab changes and disconnects', async () => {
  const fixture = await createFixtureServer();
  const dir = makeTempDir();
  const srv = spawnHttpServer({args:['--shared-browser-context', '--caps=network', '--user-data-dir=' + join(dir, 'profile')], cwd:dir});
  try {
    const endpoint = new URL('/mcp', await srv.urlPromise);
    const clients = await Promise.all(['first', 'second', 'observer'].map(async name => {
      const client = await createStreamableClient(endpoint);
      await client.init({}, name);
      return client;
    }));
    const [first, second, observer] = clients;
    for (const [client, body] of [[first, 'first mock'], [second, 'second mock']]) {
      const reply = await client.callTool('browser_route', {pattern:'**/hello', body, contentType:'text/html'});
      assert.ok(!reply.isError, reply.content[0].text);
    }
    await observer.callTool('browser_tabs', {action:'new', url:fixture.hello});
    const snapshot = async () => (await observer.callTool('browser_snapshot')).content[0].text;
    assert.match(await snapshot(), /second mock/);
    await second.deleteSession();
    await observer.callTool('browser_tabs', {action:'select', index:0});
    await observer.callTool('browser_navigate', {url:fixture.hello});
    assert.match(await snapshot(), /first mock/);
    await first.deleteSession();
    await observer.callTool('browser_tabs', {action:'select', index:1});
    await observer.callTool('browser_navigate', {url:fixture.hello});
    assert.match(await snapshot(), /Hello, world!/);
    await observer.deleteSession();
  } finally {
    await srv.stop();
    await fixture.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
