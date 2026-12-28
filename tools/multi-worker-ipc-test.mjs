// Deterministic multi-worker POSIX pipe IPC regression test.
// Verifies startup timeout headroom, browser death diagnostics, process-tree
// reaping on launch timeout, and concurrent multi-browser stability using a
// local HTTP fixture server and zero external URLs.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from '../client/index.js';
import { browserExecutablePath, findExecutable } from '../client/browser-types.js';

function parsePositiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const args = process.argv.slice(2);
function optionValue(name, fallback) {
  const prefix = `--${name}=`;
  const found = args.find(a => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const rounds = parsePositiveInt(optionValue('rounds', process.env.IPC_TEST_ROUNDS), 10);
const rawWorkers = optionValue('workers', process.env.IPC_TEST_WORKERS);
const maxWorkers = rawWorkers === undefined ? 4 : Number(rawWorkers);
if (!Number.isInteger(maxWorkers) || maxWorkers < 2) {
  throw new RangeError(`--workers must be an integer >= 2 (got ${rawWorkers})`);
}
const requestedEngines = optionValue('engines', process.env.IPC_TEST_ENGINES || 'chromium,webkit')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
if (!requestedEngines.length || requestedEngines.some(name => !['chromium', 'webkit'].includes(name))) {
  throw new RangeError(`--engines must list chromium or webkit (got ${requestedEngines.join(',')})`);
}
const skipMocks = args.includes('--skip-mocks');
const skipBrowsers = args.includes('--skip-browsers');

function writeMockScript(dir, name, source) {
  const path = join(dir, name);
  writeFileSync(path, source, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    // A container's first process may leave killed orphans as zombies.
    return process.platform !== 'linux' || !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch (error) {
    return error?.code !== 'ESRCH' && error?.code !== 'ENOENT';
  }
}

async function runMockChecks() {
  const dir = mkdtempSync(join(tmpdir(), 'bloodwright-ipc-test-'));
  try {
    // 1. Slow Browser.getVersion (11.5s) must succeed when launch timeout permits.
    // Previously Page.call() enforced a hardcoded 10s limit regardless of caller timeout.
    const slowChrome = writeMockScript(dir, 'slow-chrome.mjs', `#!/usr/bin/env node
import { readSync, writeSync } from 'node:fs';
const chunk = Buffer.alloc(4096);
let buf = Buffer.alloc(0);
function readFrame() {
  for (;;) {
    const idx = buf.indexOf(0);
    if (idx !== -1) {
      const frame = buf.subarray(0, idx).toString();
      buf = buf.subarray(idx + 1);
      return JSON.parse(frame);
    }
    const n = readSync(3, chunk, 0, chunk.length, null);
    if (n === 0) return null;
    buf = Buffer.concat([buf, chunk.subarray(0, n)]);
  }
}
for (;;) {
  const msg = readFrame();
  if (!msg) break;
  if (msg.method === 'Browser.getVersion') {
    await new Promise(resolve => setTimeout(resolve, 11500));
    writeSync(4, JSON.stringify({ id: msg.id, result: { product: 'Chrome/145.0.7000.0', userAgent: 'Mock' } }) + '\\0');
  } else if (msg.method === 'Browser.close') {
    writeSync(4, JSON.stringify({ id: msg.id, result: {} }) + '\\0');
    process.exit(0);
  } else {
    writeSync(4, JSON.stringify({ id: msg.id, result: {} }) + '\\0');
  }
}
`);
    const slowBrowser = await chromium.launch({ executablePath: slowChrome, timeout: 20000 });
    try {
      assert.equal(slowBrowser.version(), '145.0.7000.0');
    } finally {
      await slowBrowser.close();
    }
    console.log('mock slow-browser-version (>10s): ok');

    // 2. WebKit exiting before newContext must report its exit code, not unexpected stdout EOF.
    const dyingWebkit = writeMockScript(dir, 'dying-webkit.sh', `#!/bin/sh
exec 3<&- 4>&-
exit 17
`);
    const deadWk = await webkit.launch({ executablePath: dyingWebkit, timeout: 10000 });
    try {
      await assert.rejects(
        deadWk.newContext(),
        /Browser closed the debugging pipe.*exit code 17/
      );
    } finally {
      await deadWk.close().catch(() => {});
    }
    console.log('mock webkit-early-exit-diagnostic: ok');

    // 3. Chromium exiting after browser.version must emit disconnected, mark
    // isConnected() false, and report its exit code cleanly on newContext.
    const dyingAfterVersion = writeMockScript(dir, 'dying-after-version.mjs', `#!/usr/bin/env node
import { readSync, writeSync } from 'node:fs';
const chunk = Buffer.alloc(4096);
let buf = Buffer.alloc(0);
for (;;) {
  const idx = buf.indexOf(0);
  if (idx !== -1) {
    const msg = JSON.parse(buf.subarray(0, idx).toString());
    buf = buf.subarray(idx + 1);
    if (msg.method === 'Browser.getVersion') {
      writeSync(4, JSON.stringify({ id: msg.id, result: { product: 'Chrome/145.0.7000.0', userAgent: 'Mock' } }) + '\\0');
      await new Promise(resolve => setTimeout(resolve, 50));
      process.exit(42);
    }
    continue;
  }
  const n = readSync(3, chunk, 0, chunk.length, null);
  if (n === 0) break;
  buf = Buffer.concat([buf, chunk.subarray(0, n)]);
}
`);
    const dyingCr = await chromium.launch({ executablePath: dyingAfterVersion, timeout: 10000 });
    try {
      const disconnected = once(dyingCr, 'disconnected');
      await Promise.race([
        disconnected,
        new Promise((_, reject) => setTimeout(() => reject(new Error('disconnected event did not fire')), 3000)),
      ]);
      assert.equal(dyingCr.isConnected(), false);
      await assert.rejects(
        dyingCr.newContext(),
        /Browser closed the debugging pipe.*exit code 42/
      );
    } finally {
      await dyingCr.close().catch(() => {});
    }
    console.log('mock chromium-post-version-exit-diagnostic: ok');

    // 4. Stalled launch timeout must reap the browser child process tree and never hang.
    const pidFile = join(dir, 'stall.pid');
    const stallChrome = writeMockScript(dir, 'stall-chrome.mjs', `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, process.pid + ' ' + child.pid);
setInterval(() => {}, 1000);
`);
    const started = Date.now();
    await assert.rejects(
      chromium.launch({ executablePath: stallChrome, timeout: 1500 }),
      /Timeout 1500ms/
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 10000, `launch timeout took too long to abort: ${elapsed}ms`);
    const stalledPids = readFileSync(pidFile, 'utf8').split(' ').map(Number);
    assert.equal(stalledPids.length, 2);
    // Wait briefly for the kernel to deliver SIGKILL and reap the exited process.
    const reapDeadline = Date.now() + 2000;
    while (stalledPids.some(isPidAlive) && Date.now() < reapDeadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.deepEqual(stalledPids.filter(isPidAlive), [], 'stalled browser processes survived launch timeout');
    console.log(`mock stalled-launch-reaps-child (${elapsed}ms): ok`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runBrowserRound(name, launcher, baseUrl, workerCount, contextsPerWorker, roundIndex) {
  const results = await Promise.allSettled(
    Array.from({ length: workerCount }, async (_, workerIndex) => {
      const browser = await launcher.launch();
      try {
        for (let c = 0; c < contextsPerWorker; c++) {
          const context = await browser.newContext();
          try {
            const page = await context.newPage();
            const path = `/r${roundIndex}/w${workerIndex}/c${c}`;
            await page.goto(`${baseUrl}${path}`);
            const heading = await page.locator('h1').textContent();
            assert.equal(heading, `Heading ${path}`);
            await page.locator('#action').click();
            const label = await page.locator('#action').textContent();
            assert.equal(label, 'clicked');
          } finally {
            await context.close();
          }
        }
      } finally {
        await browser.close();
      }
    })
  );
  const failures = results
    .filter(r => r.status === 'rejected')
    .map(r => r.reason?.message || String(r.reason));
  return failures;
}

async function runBrowserChecks() {
  const server = createServer((req, res) => {
    const path = req.url || '/';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>IPC Test</title></head><body><h1>Heading ${path}</h1><button id="action" onclick="this.textContent='clicked'">press</button></body></html>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const candidates = [
      ['chromium', chromium],
      ['webkit', webkit],
    ].filter(([name]) => requestedEngines.includes(name));

    for (const [name, launcher] of candidates) {
      if (name === 'chromium' && process.platform === 'linux' && process.getuid?.() === 0) {
        console.log('chromium: skipped (the sandbox needs an unprivileged user)');
        continue;
      }
      const exe = browserExecutablePath(name);
      if (!exe || !findExecutable(exe)) {
        console.log(`${name}: skipped (executable not found)`);
        continue;
      }
      const workerCounts = [2, 4].filter(w => w <= maxWorkers);
      if (maxWorkers > 4) workerCounts.push(maxWorkers);
      for (const workers of workerCounts) {
        let passed = 0;
        const roundFailures = [];
        for (let r = 1; r <= rounds; r++) {
          const failures = await runBrowserRound(name, launcher, baseUrl, workers, 2, r);
          if (failures.length === 0) passed++;
          else roundFailures.push({ round: r, failures });
        }
        console.log(`${name} workers=${workers}: ${passed}/${rounds} rounds passed`);
        assert.equal(
          roundFailures.length,
          0,
          `${name} workers=${workers} failures: ${JSON.stringify(roundFailures)}`
        );
      }
    }
  } finally {
    server.close();
  }
}

if (!skipMocks) await runMockChecks();
if (!skipBrowsers) await runBrowserChecks();
console.log('Multi-worker IPC checks passed');
