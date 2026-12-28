// Conformance-only base for the pinned tests/mcp/cli-fixtures.ts, which runs
// unchanged. It replaces that file's MCP fixtures, and maps the CLI entry point
// to the Blood CLI. Microsoft's CLI, daemon and browser code are never started.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test as baseTest } from './reference-mcp.mjs';
import * as engines from '../client/index.js';
import { version } from '../client/cli/registry.js';

export { writeFiles } from './reference-mcp.mjs';
export { expect } from './reference-mcp.mjs';
export default engines;

const isTraceCli = new URL(import.meta.url).searchParams.has('trace');
const cli = '../../packages/playwright-core/lib/tools/cli-client/cli.js';
const entry = fileURLToPath(new URL('../client/cli/main.js', import.meta.url));
// The pinned files are CommonJS upstream. Serve only the two paths they request.
globalThis.require = id => {
  if (id === '../../packages/playwright-core/package.json') return {version};
  if (isTraceCli && id === 'child_process') {
    return {
      execFileSync: (file, args, options) => {
        const mapped = Array.isArray(args)
          ? args.map(arg => typeof arg === 'string' && arg.endsWith('/packages/playwright-core/cli.js') ? entry : arg)
          : args;
        return execFileSync(file, mapped, options);
      },
    };
  }
  throw Error('Not available in the Blood CLI fixture: ' + id);
};
globalThis.require.resolve = id => {
  if (id === cli) return entry;
  throw Error('Not available in the Blood CLI fixture: ' + id);
};

export const test = baseTest.extend({
  // The host and the spawned CLI must discover the same disposable browser bindings.
  _cliRegistry:[async ({}, use, info) => {
    const saved = process.env.PWTEST_SERVER_REGISTRY;
    process.env.PWTEST_SERVER_REGISTRY = info.outputPath('registry');
    try { await use(); }
    finally {
      if (saved === undefined) delete process.env.PWTEST_SERVER_REGISTRY;
      else process.env.PWTEST_SERVER_REGISTRY = saved;
    }
  }, {auto:true}],
  childProcess:async ({childProcess}, use, info) => {
    const debug = fileURLToPath(new URL('./reference-cli-debug.mjs', import.meta.url));
    const runner = fileURLToPath(new URL('../.reference/playwright/packages/playwright-test/cli.js', import.meta.url));
    let debugging = false;
    await use(params => {
      const [node, file, ...args] = params.command;
      if (node === process.execPath && file === runner && args.join(' ') === 'test --debug=cli') {
        if (!fs.realpathSync(params.cwd).startsWith(info.outputPath() + path.sep)) throw Error('Expected local test project');
        debugging = true;
        return childProcess({...params, command:[node, debug, 'test']});
      }
      if (debugging && file === entry && (args[0] === 'attach' || args[0]?.startsWith('--session=')))
        return childProcess({...params, command:[node, debug, ...args]});
      return childProcess(params);
    });
  },
  // Upstream overrides server for this. Here it is a worker fixture, reset for
  // each test, so add the default pages before the test body runs.
  _defaultPages:[async ({server}, use) => {
    server.setContent('/favicon.ico', '', 'image/x-icon');
    server.setContent('/', '', 'text/html');
    server.setContent('/hello-world', '\n      <title>Title</title>\n      <body>Hello, world!</body>\n    ', 'text/html');
    await use();
  }, {auto:true}],
  mcpBrowser:async ({browserName}, use) => {
    const isTraceCli = new URL(import.meta.url).searchParams.has('trace');
    await use((isTraceCli || process.env.BLOOD_REFERENCE_CHANNEL === 'chrome') && browserName === 'chromium' ? 'chrome' : browserName);
  },
  mcpHeadless:async ({headless}, use) => { await use(headless); },
  mcpBrowserNormalized:async ({mcpBrowser}, use) => { await use(mcpBrowser.replace('chromium', 'chrome-for-testing')); },
  wsEndpoint:async ({}, use) => {
    const server = await engines.chromium.launchServer();
    try { await use(server.wsEndpoint()); }
    finally { await server.close(); }
  },
  cdpServer:async ({mcpBrowser}, use, testInfo) => {
    test.skip(!['chrome', 'msedge', 'chromium'].includes(mcpBrowser), 'CDP is not supported for non-Chromium browsers');
    let browserContext;
    const port = 9100 + (testInfo.workerIndex || 0);
    try {
      await use({
        endpoint: `http://localhost:${port}`,
        start: async () => {
          if (browserContext && browserContext.browser()?.isConnected())
            throw new Error('CDP server already exists');
          browserContext = await engines.chromium.launchPersistentContext(testInfo.outputPath('cdp-user-data-dir'), {
            headless: true,
            args: [`--remote-debugging-port=${port}`],
          });
          return browserContext;
        },
      });
    } finally { await browserContext?.close().catch(() => {}); }
  },
  // Fixtures for the pinned tests/mcp/trace-cli.spec.ts, backed by Blood CLI.
  traceFile: [async ({ server }, use, workerInfo) => {
    const browser = await engines.chromium.launch();
    const context = await browser.newContext({ viewport: { width: 800, height: 600 } });
    await context.tracing.start({ screenshots: true, snapshots: true });

    const page = await context.newPage();
    server.setContent('/', `
      <html>
        <head>
          <title>Test Page</title>
          <link rel="stylesheet" href="/style.css">
        </head>
        <body>
          <h1>Hello World</h1>
          <button id="btn">Click me</button>
          <input id="search" type="text" placeholder="Search..." />
          <a href="/page2">Go to page 2</a>
          <div id="styled">Styled text</div>
        </body>
      </html>
    `, 'text/html');
    server.setContent('/style.css', '#styled { color: rgb(255, 0, 0); }', 'text/css');
    server.setContent('/page2', `
      <html>
        <head><title>Page 2</title></head>
        <body>
          <h1>Page 2</h1>
          <iframe src="/iframe" id="frame1"></iframe>
        </body>
      </html>
    `, 'text/html');
    server.setContent('/iframe', `
      <html>
        <head><title>Iframe</title></head>
        <body>
          <p>Iframe content</p>
          <iframe src="/iframe-inner" id="frame2"></iframe>
        </body>
      </html>
    `, 'text/html');
    server.setContent('/iframe-inner', `
      <html>
        <head><title>Inner iframe</title></head>
        <body><p>Innermost</p></body>
      </html>
    `, 'text/html');
    server.setContent('/feedback', JSON.stringify({ received: true }), 'application/json');

    await page.goto(server.PREFIX);
    await page.locator('#btn').click();
    await page.locator('#search').fill('test query');
    await page.evaluate(() => {
      console.log('info message');
      console.warn('warning message');
      console.error('error message');
    });
    await page.evaluate(() => fetch('/feedback', { method: 'POST', body: 'What a great product!' }).then(res => res.text()));
    await page.route('**/blocked', route => route.abort());
    await page.evaluate(() => fetch('/blocked').catch(() => {}));
    await page.locator('a').click();
    await page.frameLocator('#frame1').frameLocator('#frame2').locator('p').click();

    await page.close();
    const baseOut = workerInfo.project?.outputDir || os.tmpdir();
    const tmpDir = path.join(baseOut, 'pw-trace-cli-' + workerInfo.workerIndex + '-' + process.pid);
    const tracePath = path.join(tmpDir, 'trace.zip');
    await fs.promises.mkdir(tmpDir, { recursive: true });
    await context.tracing.stop({ path: tracePath });
    await browser.close();

    server.reset();
    await use(tracePath);
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }, { scope: 'worker' }],
  traceCwd: [async ({ traceFile }, use, workerInfo) => {
    const baseOut = workerInfo.project?.outputDir || os.tmpdir();
    const cwd = path.join(baseOut, 'pw-trace-cwd-' + workerInfo.workerIndex + '-' + process.pid);
    await fs.promises.mkdir(cwd, { recursive: true });
    execFileSync(process.execPath, [entry, 'trace', 'open', traceFile], { cwd });
    await use(cwd);
    await fs.promises.rm(cwd, { recursive: true, force: true });
  }, { scope: 'worker' }],
  diagnosticTraceFile: async ({}, use, testInfo) => {
    const trace = testInfo.outputPath('diagnostic.trace');
    await fs.promises.writeFile(trace, [
      { type: 'context-options', version: 8, origin: 'library', browserName: 'chromium', title: 'checkout', options: { viewport: { width: 800, height: 600 } }, platform: 'linux', wallTime: 1000, monotonicTime: 0 },
      { type: 'before', callId: 'call@1', startTime: 10, class: 'Frame', method: 'goto', params: { url: 'http://example.test/' } },
      { type: 'after', callId: 'call@1', endTime: 50 },
      { type: 'before', callId: 'call@2', startTime: 60, class: 'Frame', method: 'click', params: { selector: '#submit' }, stack: [{ file: 'checkout.spec.ts', line: 12, column: 3 }] },
      { type: 'after', callId: 'call@2', endTime: 100, error: { name: 'TimeoutError', message: 'Submit timed out' } },
      { type: 'console', time: 70, messageType: 'error', text: 'Console failure', location: { url: 'http://example.test/app.js', lineNumber: 5, columnNumber: 1 } },
      { type: 'event', time: 80, class: 'BrowserContext', method: 'pageError', params: { error: { error: { name: 'Error', message: 'Page failure', stack: 'Error: Page failure\n    at http://example.test/app.js:7:2' } } } },
      { type: 'stderr', timestamp: 90, base64: Buffer.from('Stderr failure\n').toString('base64') },
    ].map(event => JSON.stringify(event)).join('\n'));
    await fs.promises.writeFile(testInfo.outputPath('diagnostic.network'), [
      { status: 204, failure: undefined },
      { status: 200, failure: 'net::ERR_CONNECTION_RESET' },
      { status: 503, failure: undefined },
    ].map(({ status, failure }, index) => JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        _monotonicTime: 20 + index,
        time: 10,
        request: { method: 'GET', url: `http://example.test/${index}`, headers: [] },
        response: { status, statusText: '', headers: [], content: { mimeType: 'text/plain' }, bodySize: 0, _failureText: failure },
      },
    })).join('\n'));
    await use(trace);
  },
  runTraceCli: async ({ childProcess, traceCwd }, use) => {
    await use(async args => {
      const child = childProcess({
        command: [process.execPath, entry, 'trace', ...args],
        cwd: traceCwd,
      });
      await child.exited;
      return {
        stdout: child.stdout.trim(),
        stderr: child.stderr.trim(),
        exitCode: await child.exitCode,
      };
    });
  },
});
