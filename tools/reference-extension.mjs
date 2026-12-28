// The pinned extension fixtures drive their own approval UI. Only the fresh
// profile and the copied build in this attempt's output directory are allowed.
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import { realpathSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {channelDirectory} from '../client/cli/registry.js';
import { chromium as engine } from '../client/index.js';
import { test as base, expect } from './reference-mcp.mjs';

// The upstream fixture closes a client-started browser through its own CDP
// connection. Keep the owner alive until that fixture has finished teardown.
const owners = new Set();
const test = base.extend({
  _extensionOwners:[async ({}, use) => {
    try { await use(); } finally {
      for (const owner of owners) await owner.close();
      owners.clear();
    }
  }, {auto:true}],
});
export {test, expect};

export const chromium = {
  executablePath: () => engine.executablePath(),
  async connectOverCDP(endpoint) {
    const file = test.info().outputPath('extension-user-data-dir', 'DevToolsActivePort');
    const port = readFileSync(file, 'utf8').split('\n')[0];
    if (endpoint !== 'http://127.0.0.1:' + port) throw Error('Expected the fixture endpoint');
    return engine.connectOverCDP(endpoint);
  },
  async launchPersistentContext(profile, options) {
    const dir = test.info().outputPath('extension');
    const dist = fileURLToPath(new URL('../.reference/playwright/packages/extension/dist/', import.meta.url));
    if (profile !== test.info().outputPath('extension-user-data-dir') || realpathSync(profile) !== profile ||
        dir !== realpathSync(dir) || options.args.join('\n') !== [
          '--remote-debugging-port=0', '--disable-extensions-except=' + dir, '--load-extension=' + dir,
        ].join('\n')) throw Error('Expected the temporary extension fixture');
    for (const name of readdirSync(dist, {recursive:true, withFileTypes:true})) {
      if (!name.isFile()) continue;
      const src = join(name.parentPath, name.name);
      const dest = join(dir, src.slice(dist.length));
      if (realpathSync(dest) !== dest) throw Error('Invalid extension path');
      // The old-version fixture changes only the manifest version.
      if (name.name === 'manifest.json') {
        const original = JSON.parse(readFileSync(src));
        const copy = JSON.parse(readFileSync(dest));
        if (isDeepStrictEqual({...copy, version:original.version}, original)) continue;
      }
      if (!readFileSync(src).equals(readFileSync(dest)))
        throw Error('Expected the pinned extension build');
    }
    const context = await engine.launchPersistentContext(profile, {args:options.args});
    // This fixture supports explicit approval only. Keep credential management
    // and non-local navigation outside the host browser's test surface.
    context.on('page', page => {
      const goto = page.goto.bind(page);
      page.goto = (url, options) => {
        if (!/^https?:\/\/(localhost|127\.0\.0\.1):\d+\//.test(url) && url !== 'about:blank')
          throw Error('Only local fixture navigation is enabled for the extension host');
        return goto(url, options);
      };
    });
    return context;
  },
};

// Keep the normal Blood MCP stdio protocol. The first call opens a fresh
// connection, so the upstream user fixture can observe the approval page.
export function extensionClient(options, info, origin, connect) {
  const {args, env = {}, clientName = 'playwright'} = options;
  if (env.PLAYWRIGHT_MCP_EXTENSION_TOKEN) throw Error('Extension credentials are not supported');
  const flag = name => {
    const index = args.indexOf('--' + name);
    return index === -1 ? args.find(a => a.startsWith('--' + name + '='))?.slice(name.length + 3) : args[index + 1];
  };
  const channel = flag('browser') ?? 'chromium';
  if (!['chrome', 'chrome-beta', 'chrome-dev', 'chrome-canary', 'chromium', 'msedge'].includes(channel))
    throw Error('Unsupported extension channel');
  const channelDir = channelDirectory(channel, {nativeLayout:true});
  if (!process.env.CHROME_CONFIG_HOME || !channelDir.startsWith(process.env.CHROME_CONFIG_HOME + '/'))
    throw Error('Expected an isolated channel directory');
  const directory = flag('user-data-dir') ?? env.PWTEST_EXTENSION_USER_DATA_DIR ?? channelDir;
  const profile = flag('profile-dir-name') ?? env.PLAYWRIGHT_MCP_PROFILE_DIR_NAME ?? 'Default';
  const executable = flag('executable-path');
  const recorder = executable === info.outputPath('fake-chrome.sh');
  const live = directory === info.outputPath('extension-user-data-dir');
  if ((!live && directory !== channelDir && directory !== info.outputPath('user-data-dir') && !(recorder && directory === info.outputPath('empty-profile'))) ||
      !/^(Default|Profile \d+)$/.test(profile))
    throw Error('Only a fresh test extension profile is supported');
  if ((executable && !recorder) || (live && !env.PLAYWRIGHT_MCP_EXECUTABLE_PATH))
    throw Error('Only the pinned running browser fixture is supported');
  const extension = {directory, profile, recorder, name:clientName,
    group:!args.includes('--no-tab-group'), title:flag('session-name'), color:flag('session-color'),
    background:args.includes('--background'), protocol:env.PWTEST_EXTENSION_PROTOCOL, video:args.includes('--caps=devtools')};
  const timeout = Number(env.PWTEST_EXTENSION_CONNECT_TIMEOUT ?? 20000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000)
    throw Error('Invalid extension connection timeout');
  extension.connectTimeout = timeout;
  let session, history = '', queue = Promise.resolve();
  let closing;
  function checkOpen() {
    if (closing) throw Error('Extension client closed');
  }
  async function closeSession() {
    if (!session) return;
    const current = session;
    session = undefined;
    try {
      writeFileSync(extension.cancel, '', {flag:'wx', mode:0o600});
    } finally {
      try { await current.client.close(); }
      finally { history = (history + current.stderr()).slice(-65536); }
    }
  }
  async function call(params) {
    checkOpen();
    if (!session) {
      if (directory === channelDir && !existsSync(join(directory, profile)))
        return {isError:true, content:[{type:'text', text:'### Error\nPlaywright Extension not found in "' + join(directory, profile) + '"'}]};
      if (live && !existsSync(join(directory, 'DevToolsActivePort'))) {
        const dir = info.outputPath('extension');
        const host = await chromium.launchPersistentContext(directory, {args:[
          '--remote-debugging-port=0', '--disable-extensions-except=' + dir, '--load-extension=' + dir,
        ]});
        if (closing) {
          await host.close();
          checkOpen();
        }
        owners.add(host);
      }
      extension.cancel = info.outputPath('cancel-' + randomUUID());
      session = connect('chromium', info.outputPath(), {origin, storage:options.config?.capabilities?.includes('storage')}, info.outputPath(), undefined, undefined, extension);
      try { await session.initialize(clientName); }
      catch (error) { await closeSession().catch(() => {}); throw error; }
    }
    if (params.name === 'browser_run_code_unsafe' || params.name === 'browser_run_code') {
      const {extensionAction} = await import('./reference-extension-actions.mjs');
      try { params = extensionAction(params.arguments, origin); }
      catch (error) { return {isError:true, content:[{type:'text', text:'### Error\n' + error.message}]}; }
    }
    checkOpen();
    let result;
    try { result = await session.client.callTool(params); }
    catch (error) {
      await closeSession().catch(() => {});
      throw error;
    }
    if (result.isError && /User closed the connect page|Extension approval timed out|Extension disconnected|Target page, context or browser has been closed/.test(result.content[0]?.text ?? ''))
      await closeSession().catch(() => {});
    return result;
  }
  const client = {
    callTool(params) {
      // Retry only on the next explicit call, never replay a click or navigation.
      const current = queue.then(() => call(params));
      queue = current.catch(() => {});
      return current;
    },
    close() {
      // Cancel pending approval immediately. Queued actions must never open
      // another browser after the owner has requested shutdown.
      closing ??= Promise.resolve().then(closeSession).finally(() => queue);
      return closing;
    },
  };
  return {client, stderr:() => (history + (session?.stderr() ?? '')).slice(-65536)};
}
