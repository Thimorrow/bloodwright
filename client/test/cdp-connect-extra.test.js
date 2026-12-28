// Synthetic regression tests for connectOverCDP options and lifecycle:
// default User-Agent, isLocal, and artifactsDir/tracesDir cleanup.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { arch, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PLAYWRIGHT_VERSION } from '../api.js';
import { chromium } from '../index.js';

const root = mkdtempSync(join(realpathSync(tmpdir()), 'blood-cdp-extra-'));
process.env.TMPDIR = root;
test.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const native = { skip: !process.env.CHROMIUM, timeout: 30000 };

function expectedDefaultUserAgent() {
  let system = 'unknown unknown';
  try {
    if (process.platform === 'linux') {
      const fields = Object.fromEntries(readFileSync('/etc/os-release', 'utf8').split('\n')
        .map(line => line.match(/^(\w+)="?(.*?)"?$/)?.slice(1)).filter(Boolean));
      system = `${fields.ID || 'linux'} ${fields.VERSION_ID || 'unknown'}`;
    } else if (process.platform === 'darwin') {
      const version = execFileSync('/usr/bin/sw_vers', ['-productVersion'], { encoding: 'utf8' });
      system = `macOS ${version.trim().split('.').slice(0, 2).join('.')}`;
    } else if (process.platform === 'win32') {
      system = `windows ${release().split('.').slice(0, 2).join('.')}`;
    }
  } catch {}
  const node = process.versions.node.split('.').slice(0, 2).join('.');
  return `Playwright/${PLAYWRIGHT_VERSION} (${arch()}; ${system}) node/${node}${process.env.CI ? ' CI/1' : ''}`;
}

async function freePort() {
  const server = createSocketServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  server.close();
  await once(server, 'close');
  return port;
}

async function shared(t) {
  const port = await freePort();
  const browser = await chromium.launch({ args: ['--remote-debugging-port=' + port] });
  t.after(() => browser.close().catch(() => {}));
  return { browser, port, endpoint: 'http://127.0.0.1:' + port };
}

test('connectOverCDP sends Playwright default User-Agent and allows override', async t => {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ kind: 'http', url: req.url, ua: req.headers['user-agent'], foo: req.headers.foo });
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket) => {
    seen.push({ kind: 'ws', url: req.url, ua: req.headers['user-agent'], foo: req.headers.foo });
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const expectedUA = expectedDefaultUserAgent();

  await assert.rejects(chromium.connectOverCDP(`http://127.0.0.1:${port}`, { headers: { foo: 'bar' } }));
  await assert.rejects(chromium.connectOverCDP(`ws://127.0.0.1:${port}/ws`, { headers: { foo: 'bar' }, timeout: 500 }));
  await assert.rejects(chromium.connectOverCDP(`http://127.0.0.1:${port}`, { headers: { 'User-Agent': 'CustomUA/1' } }));

  assert.deepEqual(seen, [
    { kind: 'http', url: '/json/version/', ua: expectedUA, foo: 'bar' },
    { kind: 'ws', url: '/ws', ua: expectedUA, foo: 'bar' },
    { kind: 'http', url: '/json/version/', ua: 'CustomUA/1', foo: undefined },
  ]);
});

test('connectOverCDP validates isLocal and sets _isBrowserCollocatedWithServer', native, async t => {
  const { endpoint } = await shared(t);
  await assert.rejects(chromium.connectOverCDP(endpoint, { isLocal: 'yes' }), /isLocal: expected boolean/);

  const remote = await chromium.connectOverCDP(endpoint);
  t.after(() => remote.close().catch(() => {}));
  assert.equal(remote._isBrowserCollocatedWithServer, false);

  const local = await chromium.connectOverCDP(endpoint, { isLocal: true });
  t.after(() => local.close().catch(() => {}));
  assert.equal(local._isBrowserCollocatedWithServer, true);
});

test('connectOverCDP cleans up generated artifactsDir on remote disconnect', native, async t => {
  const { browser, endpoint } = await shared(t);
  const cdp = await chromium.connectOverCDP(endpoint);
  const dir = cdp.options.artifactsDir;
  assert.ok(dir && existsSync(dir));
  assert.equal(cdp.options.tracesDir, dir);

  await Promise.all([
    once(cdp, 'disconnected'),
    browser.close(),
  ]);
  assert.equal(existsSync(dir), false);
});

test('connectOverCDP preserves caller-provided artifactsDir and tracesDir on disconnect', native, async t => {
  const { browser, endpoint } = await shared(t);
  const artifactsDir = mkdtempSync(join(root, 'custom-artifacts-'));
  const tracesDir = mkdtempSync(join(root, 'custom-traces-'));

  const cdp = await chromium.connectOverCDP(endpoint, { artifactsDir, tracesDir });
  assert.equal(cdp.options.artifactsDir, artifactsDir);
  assert.equal(cdp.options.tracesDir, tracesDir);

  await Promise.all([
    once(cdp, 'disconnected'),
    browser.close(),
  ]);
  assert.equal(existsSync(artifactsDir), true);
  assert.equal(existsSync(tracesDir), true);
});

test('connectOverCDP removes generated artifactsDir if connection fails', async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/refuse` }));
  });
  server.on('upgrade', (req, socket) => {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  const { readdirSync } = await import('node:fs');
  const before = readdirSync(root).filter(name => name.startsWith('playwright-artifacts-'));
  await assert.rejects(chromium.connectOverCDP(`http://127.0.0.1:${server.address().port}`));
  const after = readdirSync(root).filter(name => name.startsWith('playwright-artifacts-'));
  assert.deepEqual(after, before);
});
