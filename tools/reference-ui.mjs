// Private UI for trusted inline projects served from two loopback origins:
// UI mode on one port (with WebSocket under a random 32-hex path) and the
// trace viewer / sandboxed project file endpoint on a second port.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { chromium } from '../client/index.js';
import { runInlineTest, test as base, writeFiles, expect } from './reference-inline.mjs';
import { configSession } from './reference-setup.mjs';
import { traceViewerHTML, uiArguments, uiHTML } from './reference-ui-page.mjs';
import { startUIServers } from './reference-ui-server.mjs';
import { parseTraceZip } from './reference-ui-trace.mjs';
import { beginWebServers } from './reference-web-server.mjs';
export { expect };
export { dumpTestTree, traceFrame } from '../.reference/playwright/tests/playwright-test/ui-mode-fixtures.ts';
export const retries = 0;

async function attachTraceData(report) {
  for (const suite of report?.suites ?? []) {
    const visit = async node => {
      for (const spec of node.specs ?? []) {
        for (const test of spec.tests ?? []) {
          for (const result of test.results ?? []) {
            const trace = (result.attachments ?? []).find(a => a.name === 'trace' && a.body);
            if (!trace) continue;
            try {
              const parsed = await parseTraceZip(Buffer.from(trace.body, 'base64'));
              result.traceData = { network: parsed.network, console: parsed.console, snapshots: parsed.snapshots, actions: parsed.actions };
            } catch {
              // Ignore unreadable trace archive.
            }
          }
        }
      }
      for (const child of node.suites ?? []) await visit(child);
    };
    await visit(suite);
  }
}

async function readWebServerConfig(dir, report, env) {
  if (report?.config?.webServer) return report.config.webServer;
  const configPath = ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mts', 'playwright.config.mjs', 'playwright.config.cts', 'playwright.config.cjs']
    .map(name => join(dir, name))
    .find(file => existsSync(file));
  if (!configPath) return null;
  let source;
  try { source = readFileSync(configPath, 'utf8'); } catch { return null; }
  if (!/\bwebServer\b/.test(source)) return null;
  const session = configSession(configPath, '', dir, env);
  try {
    const loaded = await session.read();
    return loaded?.config?.webServer ?? null;
  } finally {
    await session[Symbol.asyncDispose]();
  }
}

async function probeWebServer(dir, report, env, signal) {
  const ws = await readWebServerConfig(dir, report, env);
  if (!ws) return '';
  const list = Array.isArray(ws) ? ws : [ws];
  const cwd = !Array.isArray(ws) && ws.cwd ? resolve(dir, ws.cwd) : dir;
  const host = await beginWebServers(cwd, env, list.map(s => ({ ...s, cwd: s.cwd ? resolve(dir, s.cwd) : dir })), performance.now() + 15000, { signal });
  const stopped = await host.finish();
  return (stopped.output || '') + (host.errors?.map(e => e.message).join('\n') || '');
}

export const test = base.extend({
  uiPages: async ({}, use) => use(new Map()),
  proxyServer: [async ({}, use) => {
    let targetPort = 0;
    let removePrefix = '';
    const srv = createServer((req, res) => {
      if (!targetPort) { res.writeHead(502); res.end('No upstream'); return; }
      const path = removePrefix && req.url.startsWith(removePrefix) ? (req.url.slice(removePrefix.length) || '/') : req.url;
      const upstream = httpRequest({ hostname: '127.0.0.1', port: targetPort, path, method: req.method, headers: req.headers }, upRes => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on('error', err => { if (!res.headersSent) res.writeHead(502); res.end(err.message); });
      req.pipe(upstream);
    });
    srv.on('upgrade', (req, clientSocket, head) => {
      if (!targetPort) { clientSocket.destroy(); return; }
      const path = removePrefix && req.url.startsWith(removePrefix) ? (req.url.slice(removePrefix.length) || '/') : req.url;
      const upstreamReq = httpRequest({ hostname: '127.0.0.1', port: targetPort, path, method: req.method, headers: req.headers });
      upstreamReq.on('upgrade', (upRes, upSocket, upHead) => {
        let header = `HTTP/1.1 ${upRes.statusCode || 101} ${upRes.statusMessage || 'Switching Protocols'}\r\n`;
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (Array.isArray(v)) for (const item of v) header += `${k}: ${item}\r\n`;
          else if (v !== undefined) header += `${k}: ${v}\r\n`;
        }
        clientSocket.write(header + '\r\n');
        if (upHead?.length) clientSocket.write(upHead);
        if (head?.length) upSocket.write(head);
        upSocket.pipe(clientSocket);
        clientSocket.pipe(upSocket);
        upSocket.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upSocket.destroy());
      });
      upstreamReq.on('error', () => clientSocket.destroy());
      upstreamReq.end();
    });
    await new Promise(done => srv.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${srv.address().port}`;
    try {
      await use({
        URL: url,
        forwardTo(port, opts = {}) {
          targetPort = port;
          removePrefix = opts.removePrefix || '';
        },
      });
    } finally {
      await new Promise(done => srv.close(done));
    }
  }, { scope: 'worker' }],
  writeFiles: async ({ writeFiles, uiPages }, use) => use(async files => {
    const dir = await writeFiles(files);
    await refresh(uiPages, files);
    return dir;
  }),
  deleteFile: async ({ deleteFile, uiPages }, use) => use(async file => {
    await deleteFile(file);
    await refresh(uiPages, { [file]: undefined });
  }),
  createLatch: async ({}, use, info) => use(() => {
    const file = info.outputPath(randomUUID() + '.latch');
    return {
      open: () => writeFileSync(file, ''),
      close: () => rmSync(file, { force: true }),
      blockingCode: "while (!require('node:fs').existsSync(" + JSON.stringify(file) + ")) await new Promise(r => setTimeout(r, 50));",
    };
  }),
  runUITest: async ({ uiPages, server }, use, info) => {
    const browser = await chromium.launch();
    const pending = new Set();
    const servers = [];
    const controller = new AbortController();
    try {
      await use(async (files, env = {}, options = {}) => {
        const safeEnv = env ?? {};
        const projectDir = writeFiles(info, files, true);
        const page = await browser.newPage();
        const sources = {};
        updateSources(sources, files);
        let output = '', pendingTeardown = '', active, result;
        const progress = new Map();
        const onStart = event => {
          const [project, file, title] = JSON.parse(event.key);
          progress.set(JSON.stringify([project, file, title]), { project, file, title, status: 'running' });
        };
        const onAttempt = (title, project, event) => {
          const [, file] = JSON.parse(event.key);
          progress.set(JSON.stringify([project, file, title]), {
            project, file, title, status: event.status, duration: event.duration,
            steps: event.steps, stdout: event.stdio?.stdout, stderr: event.stdio?.stderr, annotations: event.annotations,
          });
          return true;
        };
        const execute = async (params, paths = []) => {
          const additionalArgs = paths.map(path => RegExp.escape(path) + '$');
          additionalArgs.push(...uiArguments(options.additionalArgs, params));
          const runParams = { workers: 1, 'repeat-each': 1, ...(!params.list && { trace: 'on' }), ...params };
          const task = runInlineTest(info, {}, runParams, safeEnv, { cwd: options.cwd, additionalArgs }, false, {
            reuse: true, ui: true, reportSteps: true, onAttempt, onStart, signal: active?.signal ?? controller.signal,
          });
          pending.add(task);
          try { return await task; } finally { pending.delete(task); }
        };
        const allowedRoots = [projectDir];
        const uiServers = await startUIServers({
          useWeb: Boolean(options.useWeb),
          allowedRoots,
          renderUI: uiHTML,
          renderTraceViewer: traceViewerHTML,
          handlers: {
            list: async ({ changed }) => {
              const { report } = await execute({ list: true, 'only-changed': changed });
              for (const project of report?.config?.projects ?? []) {
                if (project.outputDir && !allowedRoots.includes(project.outputDir)) allowedRoots.push(project.outputDir);
              }
              let serverOutput = '';
              try {
                serverOutput = await probeWebServer(projectDir, report, safeEnv, controller.signal);
              } catch (error) {
                serverOutput = String(error?.message || error) + '\n';
              }
              return { report, sources, fixtureOrigin: new URL(server.PREFIX).origin, output: serverOutput };
            },
            progress: async () => result ?? { progress: [...progress.values()] },
            stop: async () => { active?.abort(); return {}; },
            run: async ({ files, grep, projects, noDeps, maxFailures }) => {
              if (active) return { status: 409, body: { error: 'Already running' } };
              active = new AbortController();
              const run = active;
              const cancel = () => run.abort();
              controller.signal.addEventListener('abort', cancel, { once: true });
              progress.clear();
              result = undefined;
              const params = {
                grep,
                ...projects?.length && { project: projects },
                ...noDeps && { 'no-deps': true },
                ...maxFailures && { 'max-failures': maxFailures },
              };
              execute(params, files).then(async ({ report, output: text, teardownOutput = '' }) => {
                await attachTraceData(report);
                if (teardownOutput) pendingTeardown += teardownOutput;
                result = { report, output: text };
              }, error => {
                result = run.signal.aborted ? { stopped: true, progress: [...progress.values()] } : { error: error.message };
              }).finally(() => {
                controller.signal.removeEventListener('abort', cancel);
                active = undefined;
              });
              return {};
            },
          },
        });
        servers.push(uiServers);
        // A closed UI must not leave its run behind.
        const flushTeardown = () => {
          if (pendingTeardown) {
            output += pendingTeardown;
            pendingTeardown = '';
          }
        };
        page.on('close', () => { active?.abort(); flushTeardown(); });
        await page.goto(uiServers.uiUrl);
        uiPages.set(page, { sources, broadcast: uiServers.broadcast });
        const kill = () => { flushTeardown(); return page.close(); };
        return {
          page,
          testProcess: {
            outputLines: () => output.split('\n').filter(l => l.startsWith('%%')).map(l => l.slice(2).trim()),
            kill,
            process: { kill },
          },
        };
      });
    } finally {
      controller.abort();
      await browser.close();
      await Promise.allSettled([...pending]);
      await Promise.allSettled(servers.map(s => s.close()));
    }
  },
});

function updateSources(sources, files) {
  for (const [file, text] of Object.entries(files)) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    if (typeof text === 'string') sources[file] = text;
    else delete sources[file];
  }
}

async function refresh(pages, changes) {
  const files = Object.keys(changes);
  for (const [page, entry] of pages) {
    updateSources(entry.sources, changes);
    if (!page.isClosed()) {
      await page.evaluate(f => window.dispatchEvent(new CustomEvent('projectchange', { detail: f })), files);
    }
  }
}
