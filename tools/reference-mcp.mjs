// Only for reviewed, local tests/mcp specs. No SDK, shell or upstream browser runtime.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { constants, closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect as baseExpect } from '../client/test.js';

export async function writeFiles(files, {update = false} = {}) {
  const {writeFiles: writeProject} = await import('./reference-inline.mjs');
  return writeProject(test.info(), files, !update);
}

// Log paths in server output are untrusted. Keep reads inside this test.
export async function consoleEntries(response) {
  const name = response.events?.match(/New console entries: ([^\r\n#]+\.log)(?:#L\d+)?/)?.[1];
  if (!name || !/^[\w.-]+\.log$/.test(name)) throw Error('Invalid console log path');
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

const driver = fileURLToPath(new URL('../form-test', import.meta.url));

function connect(browser, cwd, config) {
  const env = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, BLOOD_ENGINE: browser,
    BLOOD_AGENT: 'mcp', BLOOD_MCP_REFERENCE: JSON.stringify(config) };
  if (process.platform === 'win32') Object.assign(env, {
    SystemRoot:process.env.SystemRoot, TEMP:cwd, TMP:cwd,
    BLOOD_WINDOWS_NODE:process.execPath,
    BLOOD_WINDOWS_PIPE:fileURLToPath(new URL('../client/windows-pipe.mjs', import.meta.url)),
  });
  if (!['chromium','firefox','webkit'].includes(browser)) throw Error('Unsupported MCP browser');
  const key = browser.toUpperCase();
  if (!process.env[key]) throw Error('Missing ' + key + ' executable');
  env[key] = process.env[key];
  const child = spawn(driver, [], { cwd, env, stdio: 'pipe' });
  let sequence = 0, stderr = '', failure;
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
    callTool: params => rpc('tools/call', params),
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

export const test = base.extend({
  mcpArgs: [undefined, {option:true}],
  mcpCaps: [undefined, {option:true}],
  mcpBrowser: async ({browserName}, use) => use(browserName),
  mcpHeadless: async ({headless}, use) => use(headless),
  mcpBrowserNormalized: async ({mcpBrowser}, use) => use(mcpBrowser === 'chromium' ? 'chrome-for-testing' : mcpBrowser),
  startClient: async ({server, mcpBrowser, mcpArgs, mcpCaps}, use, info) => {
    const clients = [];
    try {
      await use(async (options = {}) => {
        for (const key of Object.keys(options))
          if (!['args', 'clientName', 'noTimeoutForTest'].includes(key)) throw Error('Unsupported MCP client option: ' + key);
        const config = {origin:server.PREFIX, timeout:options.noTimeoutForTest ? 5000 : 10000};
        const caps = new Set(mcpCaps || []);
        const args = [...(mcpArgs || []), ...(options.args || [])];
        for (let i = 0; i < args.length; i++) {
          const arg = args[i];
          if (arg === '--snapshot-boxes') config.boxes = true;
          else if (arg === '--test-id-attribute' && args[i+1]) config.testId = args[++i];
          else if (/^--snapshot-mode=(full|none)$/.test(arg)) config.snapshot = arg.split('=')[1];
          else if (/^--timeout-action=\d+$/.test(arg)) config.timeout = Number(arg.split('=')[1]);
          else if (arg.startsWith('--caps=')) arg.slice(7).split(',').forEach(cap => caps.add(cap));
          else if (arg === '--vision') caps.add('vision');
          else throw Error('Unsupported MCP option: ' + arg);
        }
        config.testing = caps.has('testing');
        config.network = caps.has('network');
        config.vision = caps.has('vision');
        const session = connect(mcpBrowser, info.outputPath(), config);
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
    if (!/^[\w.-]+\.yml$/.test(link[1])) throw Error('Invalid snapshot path');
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

// Require a string even in negative substring assertions, so a missing field fails.
expect.not = {
  stringMatching: pattern => {
    const re = new RegExp(pattern);
    return baseExpect.stringMatching(new RegExp('^(?![\\s\\S]*(?:' + re.source + '))', re.flags));
  },
  stringContaining: text => baseExpect.stringMatching(new RegExp('^(?![\\s\\S]*' + RegExp.escape(text) + ')')),
};
