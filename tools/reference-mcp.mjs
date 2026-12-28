// Only for reviewed, local tests/mcp specs. No SDK, shell or upstream browser runtime.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync, lstatSync, readdirSync, unlinkSync, constants, closeSync, openSync, readFileSync,
  accessSync, existsSync, readlinkSync, realpathSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { join, relative, resolve, sep } from 'node:path';
import { test as base, expect as baseExpect } from '../client/test.js';
import { Videos } from '../client/video.js';
import { matches } from '../client/expect.js';
import { chromium } from '../client/index.js';
import { ignoredDefaults } from '../client/attachment.js';
import { checkEndpoint, versionURL } from '../client/cdp-endpoint.js';
import { commonFixtures } from '../.reference/playwright/tests/config/commonFixtures.ts';
import { forwardableArgs, resolveConfig } from './reference-mcp-config.mjs';
import { connectTestMcp, prepareDebugTest as prepareDebug } from './reference-test-mcp-client.mjs';

export const mcpServerPath = [fileURLToPath(new URL('./reference-mcp-http.mjs', import.meta.url))];
export const prepareDebugTest = (...args) => prepareDebug(writeFiles, ...args);

export async function writeFiles(files, {update = false} = {}) {
  const {writeFiles: writeProject} = await import('./reference-inline.mjs');
  return writeProject(test.info(), files, !update);
}

// Log paths in server output are untrusted. Keep reads inside this test.
export async function consoleEntries(response) {
  const name = response.events?.match(/New console entries: ([^\r\n#]+\.log)(?:#L\d+)?/)?.[1];
  if (!name || !/^(?:\.playwright-mcp\/)?[\w.-]+\.log$/.test(name)) throw Error('Invalid console log path');
  const fd = openSync(test.info().outputPath(name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try { return readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
}

export function formatLog(stderr) {
  const entries = Object.create(null);
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('pw:mcp:test')) continue;
    const message = line.replace(/^pw:mcp:test\s+/, '');
    entries[message] = (entries[message] ?? 0) + 1;
  }
  return {...entries};
}


const responseRoots = new WeakMap();
const driver = fileURLToPath(new URL('../form-test', import.meta.url));

// Logs belong to an explicit, disposable fixture session. Reopen for each
// entry so a failed write cannot poison subsequent tool calls.
function sessionEntry(params, response, cwd) {
  const name = params.name;
  const {code, page, snapshot, inlineSnapshot, error, result} = parseResponse(response, cwd);
  const sensitive = /type|cookie|storage|fill|press|secret|evaluate/.test(name);
  const block = value => ['```json', JSON.stringify(value, null, 2), '```'].join('\n');
  const args = sensitive ? '[redacted]' : params.arguments ?? {};
  const data = sensitive ? '[redacted]' : {code, page, snapshot, inlineSnapshot, error, result};
  return ['### Tool call: ' + name, '- Args', block(args), '- Result', block(data), '', ''].join('\n');
}

function evictOutput(cwd, limit) {
  if (!(limit > 0)) return;
  let files = [];
  for (const entry of readdirSync(cwd, {withFileTypes:true})) {
    if (!entry.isFile() || entry.name.startsWith('.')) continue;
    const full = join(cwd, entry.name);
    try {
      const st = lstatSync(full, {bigint:true});
      if (st.isFile()) files.push({full, size:Number(st.size), mtime:st.mtimeNs});
    } catch {}
  }
  files.sort((a, b) => (a.mtime < b.mtime ? -1 : a.mtime > b.mtime ? 1 : a.full.localeCompare(b.full)));
  let total = files.reduce((sum, f) => sum + f.size, 0);
  while (total > limit && files.length > 1) {
    const oldest = files.shift();
    try { unlinkSync(oldest.full); total -= oldest.size; } catch {}
  }
}

// One driver process and its JSON-RPC connection.
function driverProcess(env, cwd, onStderr, onVideo) {
  const child = spawn(driver, [], { cwd, env, stdio: 'pipe' });
  let sequence = 0, output = '', failure;
  const pending = new Map();
  const fail = error => {
    failure ??= error;
    for (const {reject} of pending.values()) reject(failure);
    pending.clear();
  };
  child.stderr.setEncoding('utf8').on('data', data => {
    output = (output + data).slice(-65536);
    onStderr(data);
  });
  child.on('error', fail);
  child.stdin.on('error', fail);
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    if (pending.size || !child.stdin.writableEnded || code !== 0)
      fail(Error('MCP driver exited (' + (signal ?? code) + '): ' + output));
    resolve();
  }));
  createInterface({input: child.stdout}).on('line', line => {
    try {
      const msg = JSON.parse(line);
      if (msg.event === 'video' || msg.event === 'frame') onVideo?.(msg);
      // Attaching to a browser reports its pages to the library client.
      if (msg.jsonrpc === undefined && typeof msg.event === 'string') return;
      const request = pending.get(msg.id);
      if (msg.jsonrpc !== '2.0' || !request || ('error' in msg) === ('result' in msg))
        throw Error('Unexpected MCP response: ' + line.slice(0, 512));
      pending.delete(msg.id);
      if (msg.error) request.reject(Error(JSON.stringify(msg.error)));
      else request.resolve(msg.result);
    } catch (error) { fail(error); }
  });
  const send = msg => child.stdin.write(JSON.stringify({jsonrpc:'2.0', ...msg}) + '\n');
  async function rpc(method, params = {}) {
    if (failure) throw failure;
    const id = ++sequence;
    const timer = setTimeout(() => fail(Error('MCP timeout: ' + method)), 40000);
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject});
        send({method, params, id});
      });
    } finally { clearTimeout(timer); }
  }
  return {
    rpc,
    async initialize(name) {
      const result = await rpc('initialize', {protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name, version:'1.0.0'}});
      if (result.protocolVersion !== '2025-11-25' || result.serverInfo?.name !== 'playwright-blood' || !result.capabilities?.tools)
        throw Error('Expected the Blood MCP server');
      send({method:'notifications/initialized'});
      await rpc('ping');
    },
    kill: () => child.kill('SIGKILL'),
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 10000);
      try { await closed; } finally { clearTimeout(timer); }
      if (failure) throw failure;
    },
  };
}

// The WebSocket address of a loopback CDP endpoint. No proxy, no redirects.
async function discover(endpoint, headers) {
  const url = checkEndpoint(endpoint, ['http:', 'https:', 'ws:', 'wss:']);
  if (url.protocol.startsWith('ws')) return url.href;
  const target = versionURL(url);
  const body = await new Promise((resolve, reject) => {
    const request = (target.protocol === 'https:' ? https : http).get(target,
      {headers, agent:false, signal:AbortSignal.timeout(30000)}, response => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          data += chunk;
          if (data.length > 1 << 20) request.destroy(Error('Response is too large'));
        });
        response.on('end', () => response.statusCode === 200 ? resolve(data) : reject(Error('Unexpected status ' + response.statusCode)));
        response.on('error', reject);
      });
    request.on('error', reject);
  }).catch(error => {
    // localhost can fail on both address families at once.
    throw Error('Could not connect to ' + target + ': ' + (error.errors?.[0]?.message || error.message || error.code));
  });
  return checkEndpoint(JSON.parse(body).webSocketDebuggerUrl, ['ws:', 'wss:']).href;
}

// Headless shell writes no lock file, so also look for a process which was
// started with this profile (Linux only).
export function profileInUse(dir) {
  try {
    const pid = Number(readlinkSync(join(dir, 'SingletonLock')).split('-').pop());
    if (pid > 0) { process.kill(pid, 0); return true; }
  } catch {}
  if (process.platform !== 'linux' || !existsSync(dir)) return false;
  const flags = ['--user-data-dir=' + dir, '--user-data-dir=' + realpathSync(dir)];
  return readdirSync('/proc').some(pid => {
    if (!/^\d+$/.test(pid)) return false;
    try { return readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').some(arg => flags.includes(arg)); }
    catch { return false; }
  });
}

function debugEnabled(debug, namespace) {
  return (debug ?? '').split(/[\s,]+/).some(item =>
    item === namespace || item.endsWith('*') && namespace.startsWith(item.slice(0, -1)));
}

function connect(browser, cwd, config, tmpDir = cwd, debug = undefined, browsersPath, extension) {
  const videos = extension?.video ? new Videos({engine:browser}) : undefined;
  let recording;
  if (videos) config.video = videos.configure({dir:cwd});
  const env = { PATH: process.env.PATH, HOME: tmpDir, TMPDIR: tmpDir, BLOOD_ENGINE: browser,
    BLOOD_AGENT: 'mcp', BLOOD_MCP_REFERENCE: JSON.stringify(config) };
  if (!['chromium','firefox','webkit'].includes(browser)) throw Error('Unsupported MCP browser');
  const key = browser.toUpperCase();
  if (!process.env[key]) throw Error('Missing ' + key + ' executable');
  env[key] = process.env[key];
  if (config.headed && browser === 'chromium' && process.env.BLOOD_CHROMIUM_FULL)
    env[key] = process.env.BLOOD_CHROMIUM_FULL;
  if (process.platform === 'win32') Object.assign(env, {
    SystemRoot:process.env.SystemRoot, TEMP:tmpDir, TMP:tmpDir,
    BLOOD_WINDOWS_NODE:process.execPath,
    BLOOD_WINDOWS_PIPE:fileURLToPath(new URL('../client/windows-pipe.mjs', import.meta.url)),
  });
  const log = config.saveSession ? mkdtempSync(join(cwd, 'session-')) : undefined;
  let stderr = log ? 'Session: ' + log + '\n' : '';
  const append = data => stderr = (stderr + data).slice(-65536);
  const report = (namespace, message) => { if (debugEnabled(debug, namespace)) append(namespace + ' ' + message + '\n'); };

  const chromiumOnly = browser === 'chromium';
  const args = chromiumOnly ? forwardableArgs(config.launchArgs ?? []) : [];
  // The trusted relaunch fixture opens a loopback port on its own
  // disposable browser. Keep the public argument filter unchanged.
  if (chromiumOnly && !config.userDataDir && !config.cdpEndpoint && !config.remoteEndpoint) {
    for (const arg of config.launchArgs ?? []) {
      if (/^--remote-debugging-port=[1-9]\d{0,4}$/.test(arg) && Number(arg.split('=')[1]) <= 65535) args.push(arg);
    }
  }
  const ignored = chromiumOnly ? config.ignoreDefaultArgs : undefined;
  // These need the browser to start, or start again, at a tool call.
  const lazy = !extension && Boolean(chromiumOnly || browsersPath || config.cdpEndpoint || config.idleTimeout || config.userDataDir || config.executablePath);
  let clientName = 'test', backend, monitor, idleTimer, queue = Promise.resolve();

  // The environment of the next driver. Errors become tool errors.
  async function launchEnv() {
    if (extension) return {env:{...env, BLOOD_REFERENCE_EXTENSION:'1', BLOOD_UPSTREAM_REFERENCE:'1', BLOOD_DRIVER_MODE:'1', TMPDIR:process.env.TMPDIR,
      BLOOD_BROWSER_SETUP:JSON.stringify({node:process.execPath, timeout:8000, extension,
        transport:fileURLToPath(new URL('./extension-transport.mjs', import.meta.url))})}};
    if (config.cdpEndpoint) {
      const headers = {'User-Agent':'Playwright-Blood/0.1', ...config.cdpHeaders};
      const endpoint = await discover(config.cdpEndpoint, headers);
      return {endpoint, headers, env:{...env, BLOOD_DRIVER_MODE:'1', BLOOD_BROWSER_SETUP:JSON.stringify({endpoint, headers,
        timeout:30000, node:process.execPath, transport:fileURLToPath(new URL('../client/cdp-transport.mjs', import.meta.url))})}};
    }
    const launch = {...env};
    if (browsersPath) {
      const rel = relative(process.env.PLAYWRIGHT_BROWSERS_PATH, env[key]);
      if (rel.startsWith('..')) throw Error('Cannot resolve browser build');
      const target = join(browsersPath, rel);
      if (!existsSync(target)) throw Error('Browser is not installed at ' + target);
      if (realpathSync(target) !== realpathSync(env[key])) throw Error('Expected the pinned fixture browser');
    }
    if (config.executablePath) {
      const executable = resolve(cwd, config.executablePath);
      try { accessSync(executable, constants.X_OK); }
      catch (error) {
        if (error.code === 'ENOENT') throw Error("Failed to launch: Browser executable doesn't exist at " + executable + ' (spawn ENOENT)');
        throw Error('Failed to launch: Error: spawn ' + error.code + ' ' + executable);
      }
      if (realpathSync(executable) !== realpathSync(env[key]) &&
          (!realpathSync(executable).startsWith(realpathSync(cwd) + sep) || !lstatSync(executable).isFile()))
        throw Error('Expected a local fixture launcher');
      launch[key] = executable;
    }
    const persistent = chromiumOnly && Boolean(config.userDataDir);
    if (persistent && profileInUse(config.userDataDir))
      throw Error('Browser is already in use for ' + config.userDataDir + ', use --isolated to run multiple instances of the same browser');
    const setup = {args, ...ignoredDefaults(browser, ignored)};
    if (persistent) {
      mkdirSync(config.userDataDir, {recursive:true, mode:0o700});
      Object.assign(setup, {persistent:true, profile:config.userDataDir});
      if (!setup.ignoreAllDefaultArgs) setup.ignoreDefaultArgs = ['--disable-extensions', ...setup.ignoreDefaultArgs ?? []];
    }
    if (config.headed) setup.ignoreDefaultArgs = [...setup.ignoreDefaultArgs ?? [], '--headless'];
    if (config.remoteEndpoint) Object.assign(setup, {endpoint:config.remoteEndpoint,
      headers:{'x-playwright-browser':browser}, node:process.execPath,
      transport:fileURLToPath(new URL('../client/browser-transport.js', import.meta.url))});
    if (setup.endpoint || config.headed || persistent || args.length || ignored && Object.keys(setup).length > 1)
      Object.assign(launch, {BLOOD_DRIVER_MODE:'1', BLOOD_BROWSER_SETUP:JSON.stringify(setup)});
    return {env:launch};
  }

  function forget() {
    clearTimeout(idleTimer);
    monitor?.close();
    monitor = undefined;
    backend = undefined;
  }

  // The driver reads its pipe only during a call. A second, silent socket
  // notices a CDP browser which goes away between calls.
  async function watch(endpoint, headers, process_) {
    const socket = new WebSocket(endpoint, {headers});
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, {once:true});
      socket.addEventListener('error', () => reject(Error('Could not connect to ' + endpoint)), {once:true});
    });
    socket.addEventListener('close', () => {
      if (monitor !== socket) return;
      report('pw:mcp:backend', 'browser disconnected');
      forget();
      process_.kill();
    });
    return socket;
  }

  async function start() {
    if (backend) return backend;
    const launch = await launchEnv();
    report('pw:mcp:test', 'create browser (' + (config.cdpEndpoint ? 'cdp' : config.userDataDir ? 'persistent' : 'isolated') + ')');
    const next = driverProcess(launch.env, cwd, append);
    try {
      await next.initialize(clientName);
      if (launch.endpoint) monitor = await watch(launch.endpoint, launch.headers, next);
      const port = args.find(arg => /^--remote-debugging-port=[1-9]\d*$/.test(arg))?.split('=')[1];
      if (!launch.endpoint && port) monitor = await watch(await discover('http://127.0.0.1:' + port, {}), {}, next);
    } catch (error) {
      next.kill();
      throw error;
    }
    report('pw:mcp:test', 'create context');
    return backend = next;
  }

  async function idleClose() {
    const current = backend;
    if (!current) return;
    forget();
    report('pw:browser', '<gracefully close start>');
    await current.close().catch(error => append(error.message + '\n'));
    report('pw:browser', '<gracefully close end>');
    report('pw:mcp:test', 'close browser');
  }

  const failed = error => ({content:[{type:'text', text:'### Error\nError: ' + error.message}], isError:true});
  async function lazyCall(params) {
    clearTimeout(idleTimer);
    if (params.name === 'browser_close' && !config.cdpEndpoint) {
      await idleClose();
      return {content:[{type:'text', text:'### Result\nNo open tabs. Navigate to a URL to create one.\n### Ran Playwright code\n```js\nawait browser.close();\n```'}]};
    }
    let current;
    try { current = await start(); }
    catch (error) { return failed(error); }
    try { return await current.rpc('tools/call', params); }
    catch (error) {
      if (backend === current) forget();
      current.kill();
      return failed(Error('Target page, context or browser has been closed: ' + error.message.slice(0, 512)));
    } finally {
      if (config.idleTimeout && backend) idleTimer = setTimeout(() => queue = queue.then(idleClose), config.idleTimeout);
    }
  }
  const serial = action => {
    const result = queue.then(action);
    queue = result.then(() => {}, () => {});
    return result;
  };

  // Without a lazy setting the driver starts with the client and stays.
  let eager;

  // Listing tools needs no browser setup, so a lazy client asks a private one.
  async function listTools(params) {
    if (eager || backend) return (eager ?? backend).rpc('tools/list', params);
    const private_ = driverProcess(env, cwd, append);
    try {
      await private_.initialize(clientName);
      return await private_.rpc('tools/list', params);
    } finally { await private_.close(); }
  }

  const client = {
    ping: async () => eager ? eager.rpc('ping') : {},
    listTools: params => serial(() => listTools(params)),
    async callTool(params) {
      const result = await (eager ? eager.rpc('tools/call', params) : serial(() => lazyCall(params)));
      if (videos && params.name === 'browser_stop_video' && !result.isError) {
        if (!recording) throw Error('Missing screencast stream');
        await videos.finish(config.video.key);
        await recording.saveAs(join(cwd, 'video-' + config.video.key + '.webm'));
        recording = undefined;
      }
      responseRoots.set(result, cwd);
      if (config.outputMaxSize) evictOutput(cwd, config.outputMaxSize);
      if (log) {
        try {
          const entry = sessionEntry(params, result, cwd);
          const fd = openSync(join(log, 'session.md'), constants.O_APPEND | constants.O_CREAT |
            constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
          try { writeFileSync(fd, entry); } finally { closeSync(fd); }
        } catch (error) {
          append('Session log write failed: ' + error.message + '\n');
        }
      }
      return result;
    },
    async close() {
      if (videos) { try { return await eager?.close(); } finally { await videos.close(); } }
      if (!lazy) return eager?.close();
      await serial(idleClose);
    },
  };
  return {
    client, stderr: () => stderr,
    async initialize(name = 'test') {
      clientName = name;
      if (lazy) return;
      eager = driverProcess((await launchEnv()).env, cwd, append, msg => {
        videos?.receive(msg);
        if (videos && msg.event === 'video') recording = videos.of(msg.page);
      });
      await eager.initialize(name);
    },
  };
}

const endpoints = new Set();
export const serverTest = base.extend(commonFixtures);

export const test = serverTest.extend({
  mcpArgs: [undefined, {option:true}],
  mcpCaps: [undefined, {option:true}],
  mcpServerType: ['mcp', {option:true}],
  mcpBrowser: async ({browserName}, use) => {
    if (browserName !== 'chromium' || process.env.BLOOD_REFERENCE_CHANNEL !== 'chrome') return use(browserName);
    const chrome = process.env.CHROME_PATH || (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/opt/google/chrome/chrome');
    if (!process.env.CHROMIUM || realpathSync(chrome) !== realpathSync(process.env.CHROMIUM))
      throw Error('Chrome channel requires CHROMIUM to point at the installed Chrome executable');
    await use('chrome');
  },
  mcpHeadless: async ({headless}, use) => use(headless),
  mcpBrowserNormalized: async ({mcpBrowser}, use) => use(mcpBrowser === 'chromium' ? 'chrome-for-testing' : mcpBrowser),
  wsEndpoint: async ({}, use) => {
    const browserServer = await chromium.launchServer();
    const endpoint = browserServer.wsEndpoint();
    endpoints.add(endpoint);
    try { await use(endpoint); }
    finally { endpoints.delete(endpoint); await browserServer.close(); }
  },
  runServerEndpoint: async ({wsEndpoint}, use) => {
    const { runServers } = await import('./reference-mcp-library.mjs');
    runServers.add(wsEndpoint);
    try { await use(wsEndpoint); } finally { runServers.delete(wsEndpoint); }
  },
  cdpServer: async ({mcpBrowser}, use, testInfo) => {
    test.skip(!['chrome', 'msedge', 'chromium'].includes(mcpBrowser), 'CDP is not supported for non-Chromium browsers');
    let browserContext;
    const port = 9100 + (testInfo.workerIndex || 0);
    try {
      await use({
        endpoint: `http://localhost:${port}`,
        start: async () => {
          if (browserContext && browserContext.browser()?.isConnected())
            throw new Error('CDP server already exists');
          browserContext = await chromium.launchPersistentContext(testInfo.outputPath('cdp-user-data-dir'), {
            headless: true,
            args: [`--remote-debugging-port=${port}`],
          });
          return browserContext;
        },
      });
    } finally { await browserContext?.close().catch(() => {}); }
  },
  startClient: async ({server, mcpBrowser, mcpArgs, mcpCaps, mcpServerType, mcpHeadless}, use, info) => {
    const clients = [];
    try {
      await use(async (options = {}) => {
        if (options.args?.includes('--extension') && info.file.includes('/tests/extension/')) {
          const {extensionClient} = await import('./reference-extension.mjs');
          const session = extensionClient(options, info, server.PREFIX, connect);
          clients.push(session.client);
          return session;
        }
        if (mcpServerType === 'test-mcp') {
          let args = [...mcpArgs ?? [], ...options.args ?? []];
          if (!args.some(arg => arg.startsWith('--config'))) args.unshift('--config=' + info.outputPath());
          args = args.filter(arg => !options.omitArgs?.includes(arg));
          const session = await connectTestMcp({cwd:options.cwd ?? info.outputPath(), args,
            roots:options.roots, clientName:options.clientName});
          clients.push(session.client);
          return {client:session.client, stderr:session.stderr};
        }
        const { localOptions, localClient } = await import('./reference-mcp-local.mjs');
        const local = localOptions(options, info.outputPath());
        options = local.options;
        const {browser, config, outputDir, cwd: clientCwd, roots, isolated, debug} = resolveConfig(options, {origin:server.PREFIX, cwd:info.outputPath(),
          browser:mcpBrowser === 'chrome' ? 'chromium' : mcpBrowser, args:mcpArgs, caps:mcpCaps, endpoints});
        const parsedRoots = !config.ignoreRoots && roots?.length
          ? roots.map(r => { try { return r.uri.startsWith('file://') ? fileURLToPath(r.uri) : null; } catch { return null; } }).filter(Boolean)
          : [];
        const existingRoot = parsedRoots.find(p => lstatSync(p, {throwIfNoEntry:false})?.isDirectory());
        const cwd = outputDir ? info.outputPath(outputDir) : (existingRoot ?? clientCwd ?? info.outputPath());
        if (mcpHeadless === false) config.headed = true;
        config.absoluteCwd = cwd;
        config.baseDir = existingRoot ?? clientCwd ?? info.outputPath();
        if (parsedRoots.length) config.roots = parsedRoots;
        else if (clientCwd) config.roots = [clientCwd];
        if (!isolated && !outputDir) {
          const hash = parsedRoots[0] ? '-' + createHash('sha256').update(parsedRoots[0]).digest('hex').slice(0, 7) : '';
          const profile = join(info.outputPath('ms-playwright'), `mcp-${browser}${hash}`);
          mkdirSync(profile, {recursive:true, mode:0o700});
          if (browser === 'chromium' && !config.context && !config.remoteEndpoint) config.userDataDir ??= profile;
        }
        if (outputDir) {
          try { mkdirSync(cwd, {mode:0o700}); }
          catch (error) { if (error.code !== 'EEXIST' || !lstatSync(cwd).isDirectory()) throw error; }
        }
        local.browsersPath = options.env?.PLAYWRIGHT_BROWSERS_PATH;
        local.crash = info.file.endsWith('/tests/mcp/crash.spec.ts');
        local.pageActions = info.file.endsWith('/tests/mcp/run-code.spec.ts');
        if (local.pageActions || local.crash || local.bind || local.endpoint || config.initPage || config.tracing || config.devtools ||
            config.recordVideo || (config.userDataDir && config.ignoreDefaultArgs)) {
          const client = localClient({browser, config, cwd, local, root:info.outputPath(), responseRoots});
          clients.push({close:client.dispose});
          return {client, stderr:() => ''};
        }
        const tmpDir = outputDir ? info.outputPath() : cwd;
        const session = connect(browser, cwd, config, tmpDir, debug, options.env?.PLAYWRIGHT_BROWSERS_PATH);
        clients.push(session.client);
        await session.initialize(options.clientName);
        return {client:session.client, stderr:session.stderr};
      });
    } finally { await Promise.all(clients.map(client => client.close())); }
  },
  client: async ({startClient}, use) => use((await startClient()).client),
});

test.beforeEach(async ({server}) => {
  if (test.info().file.endsWith("/mcp/library.spec.ts")) {
    const dir = test.info().outputPath("node_modules", "playwright-core");
    mkdirSync(dir, {recursive:true});
    writeFileSync(join(dir, "package.json"), JSON.stringify({exports:{"./lib/coreBundle":"./entry.mjs"}}));
    writeFileSync(join(dir, "entry.mjs"), "export { tools } from " + JSON.stringify(new URL("./reference-mcp-library.mjs", import.meta.url).href));
  }
  server.setContent('/favicon.ico', '', 'image/x-icon');
  server.setContent('/', '', 'text/html');
  server.setContent('/hello-world', '<title>Title</title><body>Hello, world!</body>', 'text/html');
});

// Parse the actual Markdown sections and file links using the pinned fixture's
// distinction between a linked snapshot and an inline one.
export function parseResponse(response, cwd) {
  const text = response.content[0].text;
  const sections = new Map();
  for (const section of text.split(/^### /m).slice(1)) {
    const pos = section.indexOf('\n');
    if (pos >= 0) sections.set(section.slice(0,pos), section.slice(pos+1).trim());
  }
  const raw = sections.get('Snapshot');
  const link = raw?.match(/\[Snapshot\]\(([^)]+)\)/);
  let snapshot, inlineSnapshot;
  if (link && cwd) {
    cwd = responseRoots.get(response) ?? cwd;
    if (!/^(?:\.playwright-mcp\/)?[\w.-]+\.yml$/.test(link[1])) throw Error('Invalid snapshot path');
    const fd = openSync(join(cwd, link[1]), constants.O_RDONLY | constants.O_NOFOLLOW);
    try { snapshot = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } else if (raw && !link) inlineSnapshot = raw.replace(/^```yaml\n?/, '').replace(/\n?```$/, '');
  return {text, isError:response.isError, snapshot, inlineSnapshot, page:sections.get('Page'),
    code:sections.get('Ran Playwright code')?.replace(/^```(?:js|python|java|csharp)\n/, '').replace(/\n```$/, ''),
    result:sections.get('Result'), error:sections.get('Error'), events:sections.get('Events'),
    tabs:sections.get('Open tabs'), modalState:sections.get('Modal state'), paused:sections.get('Paused'),
    attachments:response.content.length > 1 ? response.content.slice(1) : undefined};
}

function matchesResponse(actual, expected) {
  try { baseExpect(actual).toEqual(expected); return true; }
  catch (error) { if (error.name !== "AssertionError") throw error; return false; }
}

export const expect = baseExpect.extend({
  toHaveResponse(response, expected) {
    const parsed = parseResponse(response, test.info().outputPath());
    if (parsed.isError && !expected.isError) throw Error('Unexpected MCP error: ' + parsed.text);
    return {pass:matchesResponse(parsed, baseExpect.objectContaining(expected)), message:() => 'MCP response:\n' + parsed.text};
  },
  toHaveTextResponse(response, expected) {
    const text = response.content[0].text.replace(/\[id=[^\]]+\]/g, '[id=<ID>]').replace(/\([\d.]+m?s\)/g, '(XXms)').replace(/✓ /g, 'ok');
    return {pass:matchesResponse(text, expected), message:() => text};
  },
});

expect.not = baseExpect.not;
