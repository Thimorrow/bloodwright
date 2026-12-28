// Test-only library entry. Loading it never launches a browser.
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from '../client/index.js';
import { DriverProcess } from './reference-mcp-http.mjs';

export const runServers = new Set();

async function createConnection() {
  const require = createRequire(new URL('./reference-deps/package.json', import.meta.url));
  const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
  const server = new Server({name:'playwright-blood', version:'1'}, {capabilities:{tools:{}}});
  let driver, ready;
  for (const schema of [ListToolsRequestSchema, CallToolRequestSchema]) {
    server.setRequestHandler(schema, async ({method, params}) => {
      if (!driver) {
        driver = new DriverProcess({driverPath:fileURLToPath(new URL('../form-test', import.meta.url)),
          browser:'chromium', browserExecutable:process.env.CHROMIUM, cwd:process.cwd(), config:{origin:'http://127.0.0.1'}});
        ready = driver.initialize();
      }
      await ready;
      return driver.rpc(method, params);
    });
  }
  server.onclose = () => driver?.close();
  return server;
}

export const tools = {
  createConnection,
  async resolveCLIConfigForMCP({browser, endpoint}) {
    return {browser:{browserName:browser, remoteEndpoint:endpoint}};
  },
  async createBrowserWithInfo({browser:{remoteEndpoint}}) {
    const browser = await chromium.connect(remoteEndpoint);
    return {browser, browserInfo:{browserName:browser.browserType().name()}};
  },
};
