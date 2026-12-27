// Conformance-only base for the pinned tests/mcp/cli-fixtures.ts, which runs
// unchanged. It replaces that file's MCP fixtures, and maps the CLI entry point
// to the Blood CLI. Microsoft's CLI, daemon and browser code are never started.
import { fileURLToPath } from 'node:url';
import { test as baseTest } from '../client/test.js';
import * as engines from '../client/index.js';
import { version } from '../client/cli/registry.js';
import { commonFixtures } from '../.reference/playwright/tests/config/commonFixtures.ts';

export { writeFiles } from './reference-mcp.mjs';
export { expect } from '../client/test.js';
export default engines;

const cli = '../../packages/playwright-core/lib/tools/cli-client/cli.js';
const entry = fileURLToPath(new URL('../client/cli/main.js', import.meta.url));
// The pinned files are CommonJS upstream. Serve only the two paths they request.
globalThis.require = id => {
  if (id === '../../packages/playwright-core/package.json') return {version};
  throw Error('Not available in the Blood CLI fixture: ' + id);
};
globalThis.require.resolve = id => {
  if (id === cli) return entry;
  throw Error('Not available in the Blood CLI fixture: ' + id);
};

export const test = baseTest.extend({
  childProcess:commonFixtures.childProcess,
  // Upstream overrides server for this. Here it is a worker fixture, reset for
  // each test, so add the default pages before the test body runs.
  _defaultPages:[async ({server}, use) => {
    server.setContent('/favicon.ico', '', 'image/x-icon');
    server.setContent('/', '', 'text/html');
    server.setContent('/hello-world', '\n      <title>Title</title>\n      <body>Hello, world!</body>\n    ', 'text/html');
    await use();
  }, {auto:true}],
  mcpBrowser:async ({browserName}, use) => { await use(browserName); },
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
});
