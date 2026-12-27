// Only for reviewed, local tests/mcp specs. No SDK, shell or upstream browser runtime.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, mkdirSync, lstatSync, readdirSync, unlinkSync, constants, closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect as baseExpect } from '../client/test.js';
import { chromium } from '../client/index.js';
import { commonFixtures } from '../.reference/playwright/tests/config/commonFixtures.ts';
import { resolveConfig } from './reference-mcp-config.mjs';
import { connectTestMcp, prepareDebugTest as prepareDebug } from './reference-test-mcp-client.mjs';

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

function connect(browser, cwd, config, tmpDir = cwd) {
  const env = { PATH: process.env.PATH, HOME: tmpDir, TMPDIR: tmpDir, BLOOD_ENGINE: browser,
    BLOOD_AGENT: 'mcp', BLOOD_MCP_REFERENCE: JSON.stringify(config) };
  if (!['chromium','firefox','webkit'].includes(browser)) throw Error('Unsupported MCP browser');
  const key = browser.toUpperCase();
  if (!process.env[key]) throw Error('Missing ' + key + ' executable');
  env[key] = process.env[key];
  const log = config.saveSession ? mkdtempSync(join(cwd, 'session-')) : undefined;
  const child = spawn(driver, [], { cwd, env, stdio: 'pipe' });
  let sequence = 0, stderr = log ? 'Session: ' + log + '\n' : '', failure;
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
      fail(Error('MCP driver exited (' + (signal ?? code) + '): ' + stderr));
    resolve();
  }));
  createInterface({input: child.stdout}).on('line', line => {
    try {
      const msg = JSON.parse(line);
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
  const client = {
    ping: () => rpc('ping'),
    listTools: params => rpc('tools/list', params),
    async callTool(params) {
      const result = await rpc('tools/call', params);
      responseRoots.set(result, cwd);
      if (config.outputMaxSize) evictOutput(cwd, config.outputMaxSize);
      if (log) {
        try {
          const entry = sessionEntry(params, result, cwd);
          const fd = openSync(join(log, 'session.md'), constants.O_APPEND | constants.O_CREAT |
            constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
          try { writeFileSync(fd, entry); } finally { closeSync(fd); }
        } catch (error) {
          stderr = (stderr + 'Session log write failed: ' + error.message + '\n').slice(-65536);
        }
      }
      return result;
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
      try { await closed; } finally { clearTimeout(timer); }
      if (failure) throw failure;
    },
  };
  return {
    client, stderr: () => stderr,
    async initialize(name = 'test') {
      const result = await rpc('initialize', {protocolVersion:'2025-11-25', capabilities:{}, clientInfo:{name, version:'1.0.0'}});
      if (result.protocolVersion !== '2025-11-25' || result.serverInfo?.name !== 'playwright-blood' || !result.capabilities?.tools)
        throw Error('Expected the Blood MCP server');
      send({method:'notifications/initialized'});
      await client.ping();
    },
  };
}

export const serverTest = base.extend(commonFixtures);

export const test = serverTest.extend({
  mcpArgs: [undefined, {option:true}],
  mcpCaps: [undefined, {option:true}],
  mcpServerType: ['mcp', {option:true}],
  mcpBrowser: async ({browserName}, use) => use(browserName),
  mcpHeadless: async ({headless}, use) => use(headless),
  mcpBrowserNormalized: async ({mcpBrowser}, use) => use(mcpBrowser === 'chromium' ? 'chrome-for-testing' : mcpBrowser),
  wsEndpoint: async ({}, use) => {
    const browserServer = await chromium.launchServer();
    try { await use(browserServer.wsEndpoint()); }
    finally { await browserServer.close(); }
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
  startClient: async ({server, mcpBrowser, mcpArgs, mcpCaps, mcpServerType}, use, info) => {
    const clients = [];
    try {
      await use(async (options = {}) => {
        if (mcpServerType === 'test-mcp') {
          let args = [...mcpArgs ?? [], ...options.args ?? []];
          if (!args.some(arg => arg.startsWith('--config'))) args.unshift('--config=' + info.outputPath());
          args = args.filter(arg => !options.omitArgs?.includes(arg));
          const session = await connectTestMcp({cwd:options.cwd ?? info.outputPath(), args,
            roots:options.roots, clientName:options.clientName});
          clients.push(session.client);
          return {client:session.client, stderr:session.stderr};
        }
        const {browser, config, outputDir, cwd: clientCwd, roots} = resolveConfig(options, {origin:server.PREFIX, cwd:info.outputPath(),
          browser:mcpBrowser, args:mcpArgs, caps:mcpCaps});
        const parsedRoots = !config.ignoreRoots && roots?.length
          ? roots.map(r => { try { return r.uri.startsWith('file://') ? fileURLToPath(r.uri) : null; } catch { return null; } }).filter(Boolean)
          : [];
        const existingRoot = parsedRoots.find(p => lstatSync(p, {throwIfNoEntry:false})?.isDirectory());
        const cwd = outputDir ? info.outputPath(outputDir) : (existingRoot ?? clientCwd ?? info.outputPath());
        config.absoluteCwd = cwd;
        config.baseDir = existingRoot ?? clientCwd ?? info.outputPath();
        if (parsedRoots.length) config.roots = parsedRoots;
        else if (clientCwd) config.roots = [clientCwd];
        if (!config.isolated && !outputDir) {
          const hash = parsedRoots[0] ? '-' + createHash('sha256').update(parsedRoots[0]).digest('hex').slice(0, 7) : '';
          mkdirSync(join(info.outputPath('ms-playwright'), `mcp-${browser}${hash}`), {recursive:true, mode:0o700});
        }
        if (outputDir) {
          try { mkdirSync(cwd, {mode:0o700}); }
          catch (error) { if (error.code !== 'EEXIST' || !lstatSync(cwd).isDirectory()) throw error; }
        }
        const tmpDir = outputDir ? info.outputPath() : cwd;
        const session = connect(browser, cwd, config, tmpDir);
        clients.push(session.client);
        await session.initialize(options.clientName);
        return {client:session.client, stderr:session.stderr};
      });
    } finally { await Promise.all(clients.map(client => client.close())); }
  },
  client: async ({startClient}, use) => use((await startClient()).client),
});

test.beforeEach(async ({server}) => {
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

export const expect = baseExpect.extend({
  toHaveResponse(response, expected) {
    const parsed = parseResponse(response, test.info().outputPath());
    if (parsed.isError && !expected.isError) throw Error('Unexpected MCP error: ' + parsed.text);
    return {pass:this.equals(parsed, baseExpect.objectContaining(expected)), message:() => 'MCP response:\n' + parsed.text};
  },
  toHaveTextResponse(response, expected) {
    const text = response.content[0].text.replace(/\[id=[^\]]+\]/g, '[id=<ID>]').replace(/\([\d.]+m?s\)/g, '(XXms)').replace(/✓ /g, 'ok');
    return {pass:this.equals(text, expected), message:() => text};
  },
});

expect.not = baseExpect.not;
