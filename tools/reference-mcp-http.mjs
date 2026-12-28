#!/usr/bin/env node
// Standalone Streamable HTTP (/mcp) and legacy SSE (/sse, /messages) MCP server
// wrapping Bloodwright's native `form-test` driver in `BLOOD_AGENT=mcp` mode.
// Zero external dependencies (Node built-ins only).
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, openSync, closeSync, writeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveConfig, sandboxArgs } from './reference-mcp-config.mjs';

const DEFAULT_DRIVER = fileURLToPath(new URL('../form-test', import.meta.url));
const DEFAULT_PING_TIMEOUT_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 3000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-11-25';
const SHARED_CONTEXT_CLOSE_ERROR = 'Error: The browser context is shared between clients and cannot be closed.';

function buildFallbackTools(config) {
  const schema = (props = {}, required = []) => ({
    type: 'object',
    properties: props,
    ...(required.length ? { required } : {}),
  });
  const tools = [
    { name: 'browser_navigate', description: 'Navigate to a URL', inputSchema: schema({ url: { type: 'string' } }, ['url']) },
    { name: 'browser_navigate_back', description: 'Go back to the previous page', inputSchema: schema() },
    { name: 'browser_snapshot', description: 'Capture accessibility snapshot of the current page', inputSchema: schema({ target: { type: 'string' }, depth: { type: 'integer' }, boxes: { type: 'boolean' }, filename: { type: 'string' } }) },
    { name: 'browser_click', description: 'Perform click on a web page', inputSchema: schema({ target: { type: 'string' }, element: { type: 'string' }, doubleClick: { type: 'boolean' }, button: { enum: ['left', 'middle', 'right'] }, modifiers: { type: 'array', items: { type: 'string' } } }, ['target']) },
    { name: 'browser_type', description: 'Type text into editable element', inputSchema: schema({ target: { type: 'string' }, text: { type: 'string' }, slowly: { type: 'boolean' }, submit: { type: 'boolean' } }, ['target', 'text']) },
    { name: 'browser_press_key', description: 'Press a key on the keyboard', inputSchema: schema({ key: { type: 'string' } }, ['key']) },
    { name: 'browser_hover', description: 'Hover over element on page', inputSchema: schema({ target: { type: 'string' } }, ['target']) },
    { name: 'browser_drag', description: 'Perform drag and drop between two elements', inputSchema: schema({ startElement: { type: 'string' }, startTarget: { type: 'string' }, endElement: { type: 'string' }, endTarget: { type: 'string' } }, ['startTarget', 'endTarget']) },
    { name: 'browser_select_option', description: 'Select an option in a dropdown', inputSchema: schema({ target: { type: 'string' }, element: { type: 'string' }, values: { type: 'array', items: { type: 'string' } } }, ['target', 'values']) },
    { name: 'browser_fill_form', description: 'Fill multiple form fields', inputSchema: schema({ fields: { type: 'array', items: { type: 'object' } } }, ['fields']) },
    { name: 'browser_resize', description: 'Resize the browser window', inputSchema: schema({ width: { type: 'integer' }, height: { type: 'integer' } }, ['width', 'height']) },
    { name: 'browser_emulate_media', description: 'Emulate CSS media features', inputSchema: schema({ colorScheme: { type: ['string', 'null'] }, contrast: { type: ['string', 'null'] }, forcedColors: { type: ['string', 'null'] }, media: { type: ['string', 'null'] }, reducedMotion: { type: ['string', 'null'] } }) },
    { name: 'browser_wait_for', description: 'Wait for text to appear or disappear or a specified time to pass', inputSchema: schema({ text: { type: 'string' }, textGone: { type: 'string' }, time: { type: 'integer' } }) },
    { name: 'browser_find', description: 'Find text or regex in the page snapshot', inputSchema: schema({ text: { type: 'string' }, regex: { type: 'string' }, maxResults: { type: 'integer' }, filename: { type: 'string' } }) },
    { name: 'browser_handle_dialog', description: 'Handle a dialog', inputSchema: schema({ accept: { type: 'boolean' }, promptText: { type: 'string' } }, ['accept']) },
    { name: 'browser_file_upload', description: 'Upload one or multiple files', inputSchema: schema({ paths: { type: 'array', items: { type: 'string' } } }) },
    { name: 'browser_drop', description: 'Drop files onto an element', inputSchema: schema({ target: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } } }, ['target']) },
    { name: 'browser_take_screenshot', description: 'Take a screenshot of the current page', inputSchema: schema({ type: { enum: ['png', 'jpeg', 'webp'] }, quality: { type: 'integer' }, filename: { type: 'string' }, element: { type: 'string' }, target: { type: 'string' }, fullPage: { type: 'boolean' } }) },
    { name: 'browser_evaluate', description: 'Evaluate JavaScript expression on page or element', inputSchema: schema({ function: { type: 'string' }, element: { type: 'string' }, target: { type: 'string' }, ref: { type: 'string' }, filename: { type: 'string' }, format: { enum: ['json', 'string', 'default'] } }, ['function']) },
    { name: 'browser_console_messages', description: 'Returns all console messages', inputSchema: schema({ level: { type: 'string' }, filename: { type: 'string' } }) },
    { name: 'browser_network_requests', description: 'Returns all network requests since loading the page', inputSchema: schema({ filename: { type: 'string' } }) },
    { name: 'browser_network_request', description: 'Returns a specific network request', inputSchema: schema({ index: { type: 'integer' }, filename: { type: 'string' } }, ['index']) },
    { name: 'browser_tabs', description: 'List, create, close, or select a browser tab', inputSchema: schema({ action: { enum: ['list', 'new', 'select', 'close'] }, index: { type: 'integer' }, url: { type: 'string' }, isolatedContext: { type: 'string' } }, ['action']) },
    { name: 'browser_close', description: 'Close the page', inputSchema: schema() },
    { name: 'browser_run_code_unsafe', description: 'Not supported: this server has no Playwright script runtime. Use browser_evaluate for page script.', inputSchema: schema({ code: { type: 'string' }, filename: { type: 'string' } }) },
  ];
  if (config?.testing) {
    tools.push(
      { name: 'browser_verify_element_visible', inputSchema: schema({ role: { type: 'string' }, accessibleName: { type: 'string' } }, ['role', 'accessibleName']) },
      { name: 'browser_verify_text_visible', inputSchema: schema({ text: { type: 'string' } }, ['text']) },
      { name: 'browser_verify_list_visible', inputSchema: schema({ element: { type: 'string' }, target: { type: 'string' }, items: { type: 'array', items: { type: 'string' } } }, ['target', 'items']) },
      { name: 'browser_verify_value', inputSchema: schema({ type: { type: 'string' }, element: { type: 'string' }, target: { type: 'string' }, value: { type: 'string' } }, ['target', 'type', 'value']) },
    );
  }
  if (config?.vision) {
    tools.push(
      { name: 'browser_mouse_click_xy', inputSchema: schema({ x: { type: 'number' }, y: { type: 'number' }, button: { type: 'string' }, clickCount: { type: 'integer' }, delay: { type: 'integer' } }, ['x', 'y']) },
      { name: 'browser_mouse_move_xy', inputSchema: schema({ x: { type: 'number' }, y: { type: 'number' } }, ['x', 'y']) },
      { name: 'browser_mouse_drag_xy', inputSchema: schema({ startX: { type: 'number' }, startY: { type: 'number' }, endX: { type: 'number' }, endY: { type: 'number' } }, ['startX', 'startY', 'endX', 'endY']) },
      { name: 'browser_mouse_down', inputSchema: schema({ button: { enum: ['left', 'middle', 'right'] } }) },
      { name: 'browser_mouse_up', inputSchema: schema({ button: { enum: ['left', 'middle', 'right'] } }) },
      { name: 'browser_mouse_wheel', inputSchema: schema({ deltaX: { type: 'number' }, deltaY: { type: 'number' } }, ['deltaX', 'deltaY']) },
    );
  }
  if (config?.network) {
    tools.push({ name: 'browser_network_state_set', inputSchema: schema({ state: { enum: ['online', 'offline'] } }, ['state']) });
  }
  if (config?.pdf) {
    tools.push({ name: 'browser_pdf_save', inputSchema: schema({ filename: { type: 'string' } }) });
  }
  if (config?.config) {
    tools.push({ name: 'browser_get_config', inputSchema: schema() });
  }
  if (config?.storage) {
    tools.push(
      { name: 'browser_storage_state', inputSchema: schema({ filename: { type: 'string' } }) },
      { name: 'browser_set_storage_state', inputSchema: schema({ filename: { type: 'string' } }, ['filename']) },
      { name: 'browser_cookie_list', inputSchema: schema({ domain: { type: 'string' }, path: { type: 'string' } }) },
      { name: 'browser_cookie_get', inputSchema: schema({ name: { type: 'string' } }, ['name']) },
      { name: 'browser_cookie_set', inputSchema: schema({ name: { type: 'string' }, value: { type: 'string' }, domain: { type: 'string' }, path: { type: 'string' }, expires: { type: 'number' }, httpOnly: { type: 'boolean' }, secure: { type: 'boolean' }, sameSite: { enum: ['Strict', 'Lax', 'None'] } }, ['name', 'value']) },
      { name: 'browser_cookie_delete', inputSchema: schema({ name: { type: 'string' }, domain: { type: 'string' }, path: { type: 'string' } }, ['name']) },
      { name: 'browser_cookie_clear', inputSchema: schema() },
    );
    for (const area of ['localstorage', 'sessionstorage']) {
      for (const action of ['list', 'clear'])
        tools.push({ name: `browser_${area}_${action}`, inputSchema: schema() });
      for (const action of ['get', 'delete'])
        tools.push({ name: `browser_${area}_${action}`, inputSchema: schema({ key: { type: 'string' } }, ['key']) });
      tools.push({ name: `browser_${area}_set`, inputSchema: schema({ key: { type: 'string' }, value: { type: 'string' } }, ['key', 'value']) });
    }
  }
  return tools;
}

function createDebugMatcher(envDebug = process.env.DEBUG ?? '') {
  const patterns = envDebug
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(raw => {
      const negate = raw.startsWith('-');
      const pat = (negate ? raw.slice(1) : raw).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*?');
      return { negate, regex: new RegExp(`^${pat}$`) };
    });
  return namespace => {
    let enabled = false;
    for (const { negate, regex } of patterns) {
      if (regex.test(namespace)) enabled = !negate;
    }
    return message => {
      if (enabled) process.stderr.write(`${namespace} ${message}\n`);
    };
  };
}

function isUnderTest(env = process.env) {
  if (env.PWTEST_UNDER_TEST === '1' || env.PLAYWRIGHT_TEST === '1' || env.BLOOD_UPSTREAM_REFERENCE === '1')
    return true;
  const dbg = env.DEBUG ?? '';
  return dbg.split(/[\s,]+/).some(p => p === 'pw:mcp:test' || p === 'pw:mcp:*' || p === '*');
}

function resolveBrowserExecutable(browser = 'chromium', env = process.env) {
  const key = browser.toUpperCase();
  if (env[key]) return env[key];
  const roots = [
    env.PLAYWRIGHT_BROWSERS_PATH,
    fileURLToPath(new URL('../.reference/browsers', import.meta.url)),
    join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    join(env.XDG_CACHE_HOME || join(os.homedir(), '.cache'), 'ms-playwright'),
  ].filter(Boolean);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    if (browser === 'chromium') {
      const candidates = [
        join(root, 'chromium_headless_shell-1260'),
      ];
      for (const dir of candidates) {
        if (!existsSync(dir)) continue;
        for (const platform of ['mac-arm64', 'mac-x64', 'linux64', 'linux-arm64']) {
          const exe = join(dir, `chrome-headless-shell-${platform}`, 'chrome-headless-shell');
          if (existsSync(exe)) return exe;
        }
      }
    } else if (browser === 'firefox') {
      for (const exe of [
        join(root, 'firefox-1589/firefox/Nightly.app/Contents/MacOS/firefox'),
        join(root, 'firefox-1589/firefox/firefox'),
      ]) {
        if (existsSync(exe)) return exe;
      }
    } else if (browser === 'webkit') {
      const exe = join(root, 'webkit-2413/pw_run.sh');
      if (existsSync(exe)) return exe;
    }
  }
  return undefined;
}

function resolveDriverPath(env = process.env) {
  if (env.BLOOD_MCP_DRIVER) return env.BLOOD_MCP_DRIVER;
  return DEFAULT_DRIVER;
}

function createManualPromise() {
  let resolveFn, rejectFn, settled = false;
  const promise = new Promise((res, rej) => {
    resolveFn = value => { if (!settled) { settled = true; res(value); } };
    rejectFn = err => { if (!settled) { settled = true; rej(err); } };
  });
  return { promise, resolve: resolveFn, reject: rejectFn, isDone: () => settled };
}

function errorResult(message) {
  const text = message.startsWith('### Error') ? message : `### Error\n${message}`;
  return { content: [{ type: 'text', text }], isError: true };
}

function parseTabLines(result) {
  const text = result?.content?.[0]?.text ?? '';
  const tabs = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^- (\d+): (\((?:current)\) )?\[(.*?)\]\((.*?)\)(?: \[isolatedContext: (.+)\])?$/.exec(line);
    if (!match) continue;
    tabs.push({
      index: Number(match[1]),
      current: Boolean(match[2]),
      title: match[3],
      url: match[4],
      isolatedContext: match[5] ?? 'default',
      raw: line,
    });
  }
  return tabs;
}

function rewriteTabListResponse(tabs, sessionLabel) {
  const mine = tabs.filter(t => t.isolatedContext === sessionLabel);
  if (!mine.length) return { content: [{ type: 'text', text: '### Result\nNo open tabs.' }] };
  const lines = mine.map((t, i) => `- ${i}: ${t.current ? '(current) ' : ''}[${t.title}](${t.url})`);
  return { content: [{ type: 'text', text: `### Result\n${lines.join('\n')}` }] };
}

function rewriteOpenTabsSection(response, tabs, sessionLabel) {
  const text = response?.content?.[0]?.text;
  if (typeof text !== 'string' || !text.includes('### Open tabs\n')) return response;
  const mine = tabs.filter(t => t.isolatedContext === sessionLabel);
  if (mine.length <= 1) {
    const cleaned = text.replace(/### Open tabs\n[\s\S]*?(?=\n### |\s*$)\n?/, '');
    return { ...response, content: [{ ...response.content[0], text: cleaned }, ...response.content.slice(1)] };
  }
  const lines = mine.map((t, i) => `- ${i}: ${t.current ? '(current) ' : ''}[${t.title}](${t.url})`);
  const replaced = text.replace(/### Open tabs\n[\s\S]*?(?=\n### |\s*$)/, `### Open tabs\n${lines.join('\n')}`);
  return { ...response, content: [{ ...response.content[0], text: replaced }, ...response.content.slice(1)] };
}

class IdleTimer {
  constructor(timeoutMs, onIdle) {
    this._timeoutMs = timeoutMs;
    this._onIdle = onIdle;
    this._timer = undefined;
    this._disposed = false;
    this.touch();
  }
  touch() {
    if (this._disposed || !(this._timeoutMs > 0)) return;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      if (!this._disposed) this._onIdle();
    }, this._timeoutMs);
    this._timer.unref?.();
  }
  dispose() {
    this._disposed = true;
    clearTimeout(this._timer);
    this._timer = undefined;
  }
}

export class DriverProcess {
  constructor({ driverPath, browser, browserExecutable, cwd, config, userDataDir, persistent, onUnexpectedExit }) {
    this.driverPath = driverPath;
    this.browser = browser;
    this.cwd = cwd;
    this.config = config;
    this.onUnexpectedExit = onUnexpectedExit;
    this.sequence = 0;
    this.pending = new Map();
    this.stderr = '';
    this.failure = undefined;
    this.closing = false;
    this.exited = false;
    this.queue = Promise.resolve();
    this.cachedTools = undefined;
    this.knownTabs = [];
    this.activeTabContext = 'default';

    const env = {
      PATH: process.env.PATH,
      HOME: cwd,
      TMPDIR: cwd,
      BLOOD_ENGINE: browser,
      BLOOD_AGENT: 'mcp',
      LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
      FONTCONFIG_FILE: process.env.FONTCONFIG_FILE,
      BLOOD_MCP_REFERENCE: JSON.stringify(config),
    };
    if (browser === 'chromium') {
      const setup = {};
      if (config.endpoint) Object.assign(setup, {endpoint:config.endpoint,
        node:process.execPath, transport:fileURLToPath(new URL('../client/browser-transport.js', import.meta.url))});
      const args = Array.isArray(config.launchArgs) ? config.launchArgs.filter(arg => !sandboxArgs.has(arg)) : [];
      if (args.length) setup.args = args;
      if (Array.isArray(config.ignoreDefaultArgs) && config.ignoreDefaultArgs.length) setup.ignoreDefaultArgs = config.ignoreDefaultArgs;
      else if (config.ignoreDefaultArgs === true) setup.ignoreAllDefaultArgs = true;
      if (persistent && userDataDir) {
        setup.profile = userDataDir;
        setup.persistent = true;
      }
      if (Object.keys(setup).length) {
        env.BLOOD_DRIVER_MODE = '1';
        env.BLOOD_BROWSER_SETUP = JSON.stringify(setup);
      }
    }
    const key = browser.toUpperCase();
    if (!browserExecutable) throw new Error(`Missing ${key} executable`);
    env[key] = browserExecutable;

    this.child = spawn(driverPath, [], { cwd, env, stdio: 'pipe' });
    this.child.stderr.setEncoding('utf8').on('data', data => {
      this.stderr = (this.stderr + data).slice(-65536);
    });
    const fail = err => {
      if (this.failure) return;
      this.failure = err;
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
    };
    this.child.on('error', fail);
    this.child.stdin.on('error', fail);
    this.closed = new Promise(resolveClosed => {
      this.child.once('close', (code, signal) => {
        this.exited = true;
        if (!this.closing) {
          const err = new Error(`MCP driver exited (${signal ?? code}): ${this.stderr}`);
          fail(err);
          this.onUnexpectedExit?.(err);
        } else if (this.pending.size || code !== 0) {
          fail(new Error(`MCP driver exited (${signal ?? code}): ${this.stderr}`));
        }
        resolveClosed();
      });
    });
    createInterface({ input: this.child.stdout }).on('line', line => {
      try {
        const msg = JSON.parse(line);
        const request = this.pending.get(msg.id);
        if (msg.jsonrpc !== '2.0' || !request || ('error' in msg) === ('result' in msg))
          throw new Error(`Unexpected MCP response: ${line.slice(0, 512)}`);
        this.pending.delete(msg.id);
        if (msg.error) request.reject(new Error(JSON.stringify(msg.error)));
        else request.resolve(msg.result);
      } catch (err) {
        fail(err);
      }
    });
  }

  _send(msg) {
    if (this.exited || this.failure) throw this.failure ?? new Error('MCP driver closed');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
  }

  rpc(method, params = {}, timeoutMs = 40000) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    return new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        const err = new Error(`MCP timeout: ${method}`);
        this.pending.delete(id);
        rejectRpc(err);
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolveRpc(value); },
        reject: err => { clearTimeout(timer); rejectRpc(err); },
      });
      try {
        this._send({ method, params, id });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectRpc(err);
      }
    });
  }

  serialize(fn) {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  // The driver blocks on stdin between calls. Observe a deliberately opened
  // local CDP socket so a browser exit also wakes idle HTTP clients.
  async watchDebugPort() {
    const port = this.config.launchArgs?.map(arg => /^--remote-debugging-port=(\d+)$/.exec(arg)?.[1]).find(Boolean);
    if (!port || port === '0' || this.browser !== 'chromium' || this.config.endpoint) return;
    const url = 'http://127.0.0.1:' + port + '/json/version';
    const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(3000)});
    const endpoint = new URL((await response.json()).webSocketDebuggerUrl);
    if (endpoint.protocol !== 'ws:' || endpoint.host !== '127.0.0.1:' + port) throw Error('Invalid local browser endpoint');
    const socket = this.watch = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Timed out monitoring local browser')), 3000);
      socket.onopen = () => { clearTimeout(timer); resolve(); };
      socket.onerror = () => { clearTimeout(timer); reject(Error('Could not monitor local browser')); };
    });
    socket.onclose = () => {
      if (!this.closing && !this.exited) {
        this.onUnexpectedExit?.(Error('Browser disconnected'));
        void this.close().catch(() => {});
      }
    };
  }

  async initialize(clientName = 'playwright-blood-http') {
    const init = await this.rpc('initialize', {
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: clientName, version: '1.0.0' },
    });
    if (init.protocolVersion !== DEFAULT_PROTOCOL_VERSION || init.serverInfo?.name !== 'playwright-blood' || !init.capabilities?.tools)
      throw new Error('Expected the Blood MCP server');
    this._send({ method: 'notifications/initialized' });
    await this.rpc('ping');
    try {
      const listed = await this.rpc('tools/list');
      if (Array.isArray(listed?.tools)) this.cachedTools = listed.tools;
    } catch {}
    return init;
  }

  async close() {
    if (this.closing) return this.closed;
    this.closing = true;
    this.watch?.close();
    try {
      this.child.stdin.end();
    } catch {}
    const timer = setTimeout(() => {
      if (!this.exited) {
        try { this.child.kill('SIGKILL'); } catch {}
      }
    }, 4000);
    timer.unref?.();
    try {
      await this.closed;
    } finally {
      clearTimeout(timer);
    }
  }
}

class ProfileLock {
  constructor(userDataDir) {
    this.userDataDir = userDataDir;
    this.lockPath = userDataDir ? join(userDataDir, '.blood-mcp.lock') : undefined;
    this.held = false;
  }
  acquire() {
    if (!this.lockPath) {
      if (this.held) return false;
      this.held = true;
      return true;
    }
    mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
    try {
      const fd = openSync(this.lockPath, 'wx', 0o600);
      try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
      this.held = true;
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const pid = Number.parseInt(readFileSync(this.lockPath, 'utf8').trim(), 10);
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            // Stale lock from dead process.
          }
        }
        rmSync(this.lockPath, { force: true });
        const fd = openSync(this.lockPath, 'wx', 0o600);
        try { writeSync(fd, `${process.pid}\n`); } finally { closeSync(fd); }
        this.held = true;
        return true;
      } catch {
        return false;
      }
    }
  }
  release() {
    if (!this.held) return;
    this.held = false;
    if (this.lockPath) {
      try { rmSync(this.lockPath, { force: true }); } catch {}
    }
  }
}

/**
 * Manages Bloodwright `form-test` browser lifecycle across HTTP/SSE sessions:
 * - isolated: one shared browser process, one isolatedContext per client session
 * - sharedBrowserContext: one shared browser process and default context across clients
 * - persistent: exclusive lock for one active client at a time
 */
class BrowserManager {
  constructor({ driverPath, browser, browserExecutable, cwd, config, isolated, sharedBrowserContext, userDataDir, storageStatePath, idleTimeout, debug }) {
    this.driverPath = driverPath;
    this.browser = browser;
    this.browserExecutable = browserExecutable;
    this.cwd = cwd;
    this.baseConfig = config;
    this.isolated = Boolean(isolated);
    this.sharedBrowserContext = Boolean(sharedBrowserContext);
    this.userDataDir = userDataDir;
    this.storageStatePath = storageStatePath;
    this.idleTimeout = idleTimeout > 0 ? idleTimeout : 0;
    this.debug = debug;
    this.testDebug = debug('pw:mcp:test');
    this.backendDebug = debug('pw:mcp:backend');
    this.browserDebug = debug('pw:browser');

    this.mode = this.sharedBrowserContext ? 'shared' : this.isolated ? 'isolated' : 'persistent';
    this.driverPromise = undefined;
    this.driver = undefined;
    this.attachedSessions = new Set();
    this.nextContextSeq = 0;
    this.sharedIdleTimer = undefined;
    this.profileLock = new ProfileLock(this.userDataDir);
    this.persistentOwner = undefined;
    this.cachedTools = buildFallbackTools(config);
    this.closingDriver = undefined;
  }

  getTools() {
    const tools = this.driver?.cachedTools ?? this.cachedTools;
    if (this.mode !== 'shared' || !this.baseConfig.network) return tools;
    return [...tools, {name:'browser_route', description:'Mock responses on the shared page',
      inputSchema:{type:'object', properties:{pattern:{type:'string'}, body:{type:'string'}, contentType:{type:'string'}},
        required:['pattern','body'], additionalProperties:false}}];
  }

  activeBackendCount() {
    return this.driver || this.driverPromise ? 1 : 0;
  }

  _resolveDriverConfig() {
    const cfg = structuredClone(this.baseConfig);
    if (this.storageStatePath) {
      // Re-read storage state lazily at launch time so a file created after an
      // earlier failed launch is picked up on retry.
      const raw = readFileSync(this.storageStatePath, 'utf8');
      const state = JSON.parse(raw.replace(/^\uFEFF/, ''));
      cfg.storageState = {
        cookies: Array.isArray(state.cookies) ? state.cookies : [],
        origins: Array.isArray(state.origins) ? state.origins : [],
        clear: false,
      };
      cfg.context = { ...(cfg.context ?? {}), noDefaults: true };
    }
    return cfg;
  }

  async _ensureDriver() {
    if (this.driverPromise) return this.driverPromise;
    const promise = (async () => {
      const isIsolatedLaunch = this.mode === 'isolated';
      this.testDebug(this.baseConfig.endpoint ? 'create browser (remote)' : isIsolatedLaunch ? 'create browser (isolated)' : 'create browser (persistent)');
      let cfg;
      try {
        cfg = this._resolveDriverConfig();
      } catch (err) {
        this.testDebug('close browser');
        throw err;
      }
      let proc;
      try {
        proc = new DriverProcess({
          driverPath: this.driverPath,
          browser: this.browser,
          browserExecutable: this.browserExecutable,
          cwd: this.cwd,
          config: cfg,
          userDataDir: this.userDataDir,
          persistent: this.mode !== 'isolated',
          onUnexpectedExit: () => this._handleDriverCrash(proc),
        });
        await proc.initialize();
        await proc.watchDebugPort();
      } catch (err) {
        if (proc) await proc.close().catch(() => {});
        this.testDebug('close browser');
        throw err;
      }
      if (proc.cachedTools) this.cachedTools = proc.cachedTools;
      this.driver = proc;
      if (this.mode === 'shared' && this.idleTimeout > 0) {
        this.sharedIdleTimer?.dispose();
        this.sharedIdleTimer = new IdleTimer(this.idleTimeout, () => {
          void this._closeSharedDriver();
        });
      }
      return proc;
    })();
    this.driverPromise = promise;
    try {
      return await promise;
    } catch (err) {
      if (this.driverPromise === promise) this.driverPromise = undefined;
      throw err;
    }
  }

  _handleDriverCrash(crashedProc) {
    if (this.driver !== crashedProc) return;
    const affected = [...this.attachedSessions];
    this.driver = undefined;
    this.driverPromise = undefined;
    this.sharedIdleTimer?.dispose();
    this.sharedIdleTimer = undefined;
    this.attachedSessions.clear();
    if (this.mode === 'persistent') {
      this.persistentOwner = undefined;
      this.profileLock.release();
    }
    this.testDebug('close browser');
    for (const session of affected) {
      session.contextLabel = undefined;
      session.activeTabIndex = 0;
      session.idleTimer?.dispose();
      session.idleTimer = undefined;
      if (this.mode === 'isolated') this.testDebug('close context');
      this.backendDebug('browser disconnected');
    }
  }

  async _closeSharedDriver() {
    if (this.closingDriver) return this.closingDriver;
    const proc = this.driver;
    const pendingPromise = this.driverPromise;
    this.sharedIdleTimer?.dispose();
    this.sharedIdleTimer = undefined;
    if (!proc && !pendingPromise) return;

    this.driver = undefined;
    this.driverPromise = undefined;
    const sessions = [...this.attachedSessions];
    this.attachedSessions.clear();
    for (const session of sessions) {
      session.contextLabel = undefined;
      session.activeTabIndex = 0;
      session.idleTimer?.dispose();
      session.idleTimer = undefined;
    }

    const closeTask = (async () => {
      const target = proc ?? (await pendingPromise?.catch(() => undefined));
      if (target) {
        await target.close().catch(() => {});
        this.testDebug('close browser');
        if (this.mode === 'persistent') {
          this.persistentOwner = undefined;
          this.profileLock.release();
          this.browserDebug('<gracefully close end>');
        }
      }
    })();
    this.closingDriver = closeTask;
    try {
      await closeTask;
    } finally {
      if (this.closingDriver === closeTask) this.closingDriver = undefined;
    }
  }

  async _ensureSessionContext(session) {
    if (this.closingDriver) await this.closingDriver;
    if (this.mode === 'persistent') {
      if (this.persistentOwner && this.persistentOwner !== session) {
        const target = this.userDataDir || 'default profile';
        throw new Error(`Browser is already in use for ${target}, use --isolated to run multiple instances of the same browser`);
      }
      if (!this.persistentOwner) {
        if (!this.profileLock.acquire()) {
          const target = this.userDataDir || 'default profile';
          throw new Error(`Browser is already in use for ${target}, use --isolated to run multiple instances of the same browser`);
        }
        this.persistentOwner = session;
      }
    }

    let proc;
    try {
      proc = await this._ensureDriver();
    } catch (err) {
      if (this.mode === 'persistent' && this.persistentOwner === session) {
        this.persistentOwner = undefined;
        this.profileLock.release();
      }
      throw err;
    }

    if (this.attachedSessions.has(session)) return proc;

    if (this.mode === 'isolated') {
      const label = `s${++this.nextContextSeq}`;
      await proc.serialize(async () => {
        const result = await proc.rpc('tools/call', {
          name: 'browser_tabs',
          arguments: { action: 'new', isolatedContext: label, url: 'about:blank' },
        });
        if (result?.isError) {
          throw new Error(result?.content?.[0]?.text ?? 'Failed to create isolated context');
        }
        proc.knownTabs = parseTabLines(result);
        const created = proc.knownTabs.find(t => t.isolatedContext === label);
        session.contextLabel = label;
        session.activeTabIndex = created ? created.index : proc.knownTabs.length - 1;
        proc.activeTabContext = label;
      });
      this.attachedSessions.add(session);
      this.testDebug('create context');
      if (this.idleTimeout > 0) {
        session.idleTimer?.dispose();
        session.idleTimer = new IdleTimer(this.idleTimeout, () => {
          void this._closeSessionContext(session, { keepDriverIfEmpty: true });
        });
      }
      return proc;
    }

    // shared or persistent mode: reuse driver's default context.
    session.contextLabel = 'default';
    this.attachedSessions.add(session);
    this.testDebug('create context');
    return proc;
  }

  async _selectSessionTab(proc, session) {
    if (this.mode !== 'isolated' || !session.contextLabel) return [];
    const listRes = await proc.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
    let tabs = parseTabLines(listRes);
    let mine = tabs.filter(t => t.isolatedContext === session.contextLabel);
    if (!mine.length) {
      const createRes = await proc.rpc('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'new', isolatedContext: session.contextLabel, url: 'about:blank' },
      });
      if (createRes?.isError) throw new Error(createRes?.content?.[0]?.text ?? 'Failed to recreate tab');
      tabs = parseTabLines(createRes);
      mine = tabs.filter(t => t.isolatedContext === session.contextLabel);
    }
    const desired = mine.find(t => t.index === session.activeTabIndex) ?? mine[mine.length - 1];
    if (desired && !desired.current) {
      const selRes = await proc.rpc('tools/call', {
        name: 'browser_tabs',
        arguments: { action: 'select', index: desired.index },
      });
      tabs = parseTabLines(selRes);
    }
    session.activeTabIndex = desired?.index ?? session.activeTabIndex;
    proc.knownTabs = tabs;
    proc.activeTabContext = session.contextLabel;
    return tabs;
  }

  async callTool(session, name, args = {}) {
    if (this.mode === 'shared' && name === 'browser_close' && this.attachedSessions.size > 1) {
      return errorResult(SHARED_CONTEXT_CLOSE_ERROR);
    }

    if (this.mode === 'shared' && this.sharedIdleTimer) this.sharedIdleTimer.touch();
    if (this.mode === 'isolated' && session.idleTimer) session.idleTimer.touch();

    let proc;
    try {
      proc = await this._ensureSessionContext(session);
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }

    if (this.mode === 'shared' && this.sharedIdleTimer) this.sharedIdleTimer.touch();
    if (this.mode === 'isolated' && session.idleTimer) session.idleTimer.touch();

    return await proc.serialize(async () => {
      if (this.mode === 'isolated') {
        if (name === 'browser_close') {
          await this._closeIsolatedTabsOnProc(proc, session);
          return { content: [{ type: 'text', text: '### Result\nNo open tabs. Navigate to a URL to create one.\n### Ran Playwright code\n```js\nawait page.close();\n```' }] };
        }

        await this._selectSessionTab(proc, session);

        let effectiveArgs = args;
        if (name === 'browser_tabs') {
          const action = args?.action;
          const listRes = await proc.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } });
          const allTabs = parseTabLines(listRes);
          const mine = allTabs.filter(t => t.isolatedContext === session.contextLabel);
          if (action === 'list') {
            return rewriteTabListResponse(allTabs, session.contextLabel);
          }
          if (action === 'new') {
            effectiveArgs = { ...args, isolatedContext: args.isolatedContext || session.contextLabel };
            const res = await proc.rpc('tools/call', { name: 'browser_tabs', arguments: effectiveArgs });
            if (res?.isError) return res;
            const updated = parseTabLines(res);
            const cur = updated.find(t => t.current);
            if (cur) session.activeTabIndex = cur.index;
            return rewriteTabListResponse(updated, session.contextLabel);
          }
          if (action === 'select' || action === 'close') {
            const localIdx = Number(args.index);
            const target = Number.isInteger(localIdx) ? mine[localIdx] : undefined;
            if (!target && action === 'select') return errorResult('Invalid tab index');
            if (action === 'close' && mine.length <= 1 && (!args.index || localIdx === 0)) {
              await this._closeIsolatedTabsOnProc(proc, session);
              return { content: [{ type: 'text', text: '### Result\nNo open tabs. Navigate to a URL to create one.\n### Ran Playwright code\n```js\nawait page.close();\n```' }] };
            }
            if (!target) return errorResult('Invalid tab index');
            const res = await proc.rpc('tools/call', {
              name: 'browser_tabs',
              arguments: { action, index: target.index },
            });
            if (res?.isError) return res;
            const updated = parseTabLines(res);
            const cur = updated.find(t => t.current && t.isolatedContext === session.contextLabel);
            if (cur) session.activeTabIndex = cur.index;
            return rewriteTabListResponse(updated, session.contextLabel);
          }
        }

        const result = await proc.rpc('tools/call', { name, arguments: effectiveArgs });
        if (result?.content?.[0]?.text?.includes('### Open tabs\n')) {
          const listRes = await proc.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }).catch(() => undefined);
          if (listRes) return rewriteOpenTabsSection(result, parseTabLines(listRes), session.contextLabel);
        }
        return result;
      }

      if (name === '_replace_routes') return errorResult('Internal tool');
      if (name === 'browser_route' && this.mode === 'shared' && this.baseConfig.network) {
        const {pattern, body, contentType} = args;
        if (typeof pattern !== 'string' || typeof body !== 'string' ||
            (contentType !== undefined && (typeof contentType !== 'string' || /[\r\n]/.test(contentType))))
          return errorResult('Expected a pattern and inline response body');
        const entries = [...(proc.routes ?? []), {session, route:{pattern, body, contentType}}];
        const result = await this._replaceRoutes(proc, entries);
        if (result.isError) return result;
        return {...result, content:[{type:'text', text:'### Result\nRoute added for pattern: ' + pattern}]};
      }
      // shared or persistent mode: forward directly.
      const result = await proc.rpc('tools/call', { name, arguments: args });
      if (name === 'browser_tabs' && args?.action === 'new' && args?.url && !result?.isError) {
        const text = result?.content?.[0]?.text ?? '';
        if (!text.includes('### Snapshot')) {
          try {
            const snapRes = await proc.rpc('tools/call', { name: 'browser_snapshot', arguments: {} });
            const snapText = snapRes?.content?.[0]?.text ?? '';
            const match = /### Snapshot\n([\s\S]*)$/.exec(snapText);
            if (match) {
              const rawSnap = match[1].trim();
              let section = rawSnap;
              if (!/\[Snapshot\]\(/.test(rawSnap)) {
                const yaml = rawSnap.replace(/^```yaml\n?/, '').replace(/\n?```$/, '');
                const dir = join(this.cwd, '.playwright-mcp');
                mkdirSync(dir, { recursive: true, mode: 0o700 });
                const file = `page-${Date.now()}-${Math.floor(Math.random() * 1e6)}.yml`;
                const fd = openSync(join(dir, file), 'wx', 0o600);
                try { writeSync(fd, yaml); } finally { closeSync(fd); }
                section = `[Snapshot](.playwright-mcp/${file})`;
              }
              return {
                ...result,
                content: [{ ...result.content[0], text: `${text}\n### Snapshot\n${section}` }, ...result.content.slice(1)],
              };
            }
          } catch {}
        }
      }
      return result;
    });
  }

  async _closeIsolatedTabsOnProc(proc, session) {
    if (!session.contextLabel || session.contextLabel === 'default') return;
    const label = session.contextLabel;
    const listRes = await proc.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'list' } }).catch(() => undefined);
    const allTabs = parseTabLines(listRes);
    const indices = allTabs.filter(t => t.isolatedContext === label).map(t => t.index).sort((a, b) => b - a);
    for (const index of indices) {
      await proc.rpc('tools/call', { name: 'browser_tabs', arguments: { action: 'close', index } }).catch(() => {});
    }
    session.activeTabIndex = 0;
  }

  async _replaceRoutes(proc, entries) {
    const routes = entries.map(entry => entry.route);
    if (Buffer.byteLength(JSON.stringify(routes)) > 900000) return errorResult('Shared routes exceed request size limit');
    const reply = await proc.rpc('tools/call', {name:'_replace_routes', arguments:{routes}});
    if (!reply.isError) proc.routes = entries;
    return reply;
  }

  async _closeSessionContext(session, { keepDriverIfEmpty = false } = {}) {
    session.idleTimer?.dispose();
    session.idleTimer = undefined;
    if (!this.attachedSessions.has(session)) return;
    this.attachedSessions.delete(session);

    const proc = this.driver;
    if (this.mode === 'isolated') {
      const label = session.contextLabel;
      session.contextLabel = undefined;
      // Detach the last driver synchronously, before another session can
      // enqueue work on a browser that is about to be retired.
      if (!keepDriverIfEmpty && this.attachedSessions.size === 0) {
        this.testDebug('close context');
        await this._closeSharedDriver();
        return;
      }
      if (proc && !proc.exited && !proc.closing && label) {
        await proc.serialize(() => this._closeIsolatedTabsOnProc(proc, { contextLabel: label })).catch(() => {});
      }
      this.testDebug('close context');
      return;
    }

    if (this.mode === 'persistent') {
      if (this.persistentOwner === session) {
        await this._closeSharedDriver();
      }
      return;
    }

    if (this.mode === 'shared' && this.attachedSessions.size && proc?.routes) {
      await proc.serialize(async () => {
        const remaining = proc.routes.filter(entry => entry.session !== session);
        if (remaining.length !== proc.routes.length) {
          const reply = await this._replaceRoutes(proc, remaining);
          if (reply.isError) throw Error('Cannot remove disconnected client routes');
        }
      });
    }
    // shared mode: only close the browser when the last session disconnects.
    if (this.mode === 'shared' && this.attachedSessions.size === 0) {
      await this._closeSharedDriver();
    }
  }

  async releaseSession(session) {
    await this._closeSessionContext(session, { keepDriverIfEmpty: false });
  }

  async shutdownAll() {
    for (const session of [...this.attachedSessions]) {
      session.idleTimer?.dispose();
      session.idleTimer = undefined;
      if (this.mode === 'isolated') {
        const proc = this.driver;
        const label = session.contextLabel;
        session.contextLabel = undefined;
        this.attachedSessions.delete(session);
        if (proc && !proc.exited && !proc.closing && label) {
          await proc.serialize(() => this._closeIsolatedTabsOnProc(proc, { contextLabel: label })).catch(() => {});
        }
        this.testDebug('close context');
      }
    }
    await this._closeSharedDriver();
  }
}

function defaultAllowedHosts(bindHost, port) {
  const host = !bindHost || bindHost === '0.0.0.0' || bindHost === '::'
    ? 'localhost'
    : net.isIPv6(bindHost) ? `[${bindHost}]` : bindHost;
  const urlHost = new URL(`http://${host}:${port}`).host;
  return [...new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, urlHost])].map(h => h.toLowerCase());
}

function readJsonBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejectBody(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        rejectBody(Object.assign(new Error('Empty body'), { status: 400 }));
        return;
      }
      try {
        resolveBody(JSON.parse(text));
      } catch {
        rejectBody(Object.assign(new Error('Parse error'), { status: 400, jsonrpcCode: -32700 }));
      }
    });
    req.on('error', rejectBody);
  });
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function getPingTimeoutMs(env = process.env) {
  const value = env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS;
  if (value === undefined) return DEFAULT_PING_TIMEOUT_MS;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : DEFAULT_PING_TIMEOUT_MS;
}

class McpSession {
  constructor({ id, kind, browserManager, config, env, onClose, testDebug }) {
    this.id = id;
    this.kind = kind; // 'http' | 'sse'
    this.browserManager = browserManager;
    this.config = config;
    this.env = env;
    this.onClose = onClose;
    this.testDebug = testDebug;
    this.closed = false;
    this.initialized = false;
    this.clientCapabilities = {};
    this.clientInfo = {};
    this.roots = [];
    this.rootsRequested = false;
    this.contextLabel = undefined;
    this.activeTabIndex = 0;
    this.idleTimer = undefined;

    this.transportInitialized = kind === 'sse'
      ? { promise: Promise.resolve(), resolve: () => {}, isDone: () => true }
      : createManualPromise();
    this.sseRes = undefined;
    this.pendingServerRequests = new Map();
    this.serverSeq = 0;
    this.heartbeatStarted = false;
    this.heartbeatTimer = undefined;
    this.backendInitPromise = undefined;
  }

  attachSseResponse(res) {
    this.sseRes = res;
    if (this.kind === 'http') this.transportInitialized.resolve();
  }

  sendEvent(event, data) {
    if (this.closed || !this.sseRes || this.sseRes.writableEnded) return false;
    this.sseRes.write(`event: ${event}\ndata: ${data}\n\n`);
    return true;
  }

  sendServerMessage(msg) {
    return this.sendEvent('message', JSON.stringify(msg));
  }

  sendServerRequest(method, params, timeoutMs) {
    if (this.closed || !this.sseRes || this.sseRes.writableEnded)
      return Promise.reject(new Error('No active event stream'));
    const id = `srv-${++this.serverSeq}`;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pendingServerRequests.delete(id);
        rejectReq(new Error(`${method} timeout`));
      }, timeoutMs);
      timer.unref?.();
      this.pendingServerRequests.set(id, {
        resolve: value => { clearTimeout(timer); resolveReq(value); },
        reject: err => { clearTimeout(timer); rejectReq(err); },
      });
      if (!this.sendServerMessage({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })) {
        clearTimeout(timer);
        this.pendingServerRequests.delete(id);
        rejectReq(new Error('Event stream closed'));
      }
    });
  }

  handleClientResponse(msg) {
    const pending = this.pendingServerRequests.get(msg.id);
    if (!pending) return false;
    this.pendingServerRequests.delete(msg.id);
    if ('error' in msg && msg.error) pending.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
    else pending.resolve(msg.result);
    return true;
  }

  _startHeartbeat() {
    if (this.kind !== 'http' || this.heartbeatStarted || this.closed) return;
    const timeout = getPingTimeoutMs(this.env);
    if (timeout <= 0) return;
    this.heartbeatStarted = true;
    const beat = () => {
      if (this.closed) return;
      this.sendServerRequest('ping', undefined, timeout).then(() => {
        if (this.closed) return;
        this.heartbeatTimer = setTimeout(beat, HEARTBEAT_INTERVAL_MS);
        this.heartbeatTimer.unref?.();
      }).catch(() => {
        void this.close();
      });
    };
    beat();
  }

  async _ensureBackendReady() {
    if (this.backendInitPromise) return this.backendInitPromise;
    const promise = (async () => {
      if (this.clientCapabilities?.roots && !this.config?.ignoreRoots && !this.rootsRequested) {
        this.rootsRequested = true;
        await Promise.race([
          this.transportInitialized.promise,
          new Promise(r => { const t = setTimeout(r, 5000); t.unref?.(); }),
        ]);
        if (!this.closed && this.sseRes && !this.sseRes.writableEnded) {
          try {
            const reply = await this.sendServerRequest('roots/list', undefined, 5000);
            if (Array.isArray(reply?.roots)) this.roots = reply.roots;
          } catch {}
        }
      }
      if (this.kind === 'http' && !this.heartbeatStarted) {
        void this.transportInitialized.promise.then(() => {
          if (!this.closed) this._startHeartbeat();
        });
      }
    })();
    this.backendInitPromise = promise;
    return promise;
  }

  async handleRpcMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0')
      return jsonRpcError(msg?.id ?? null, -32600, 'Invalid Request');

    // Client response to a server-initiated request (e.g. roots/list or ping).
    if (!msg.method) {
      if ('result' in msg || 'error' in msg) {
        this.handleClientResponse(msg);
        return undefined;
      }
      return jsonRpcError(msg.id ?? null, -32600, 'Invalid Request');
    }

    // Notifications have no id.
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === 'notifications/initialized') this.initialized = true;
      return undefined;
    }

    const { id, method, params } = msg;
    if (method === 'initialize') {
      this.clientCapabilities = params?.capabilities ?? {};
      this.clientInfo = params?.clientInfo ?? {};
      const requested = params?.protocolVersion;
      const version = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'playwright-blood', version: '0.1.0' },
      });
    }
    if (method === 'ping') return jsonRpcResult(id, {});
    if (method === 'tools/list') return jsonRpcResult(id, { tools: this.browserManager.getTools() });
    if (method === 'tools/call') {
      const name = params?.name;
      if (typeof name !== 'string' || !name) return jsonRpcError(id, -32602, 'Invalid tool name');
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      await this._ensureBackendReady();
      if (this.closed) return jsonRpcError(id, -32000, 'Session closed');
      const result = await this.browserManager.callTool(this, name, args);
      return jsonRpcResult(id, result);
    }
    return jsonRpcError(id, -32601, 'Method not found');
  }

  async close({ emitLog = true } = {}) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    for (const { reject } of this.pendingServerRequests.values()) reject(new Error('Session closed'));
    this.pendingServerRequests.clear();
    this.onClose?.(this);
    if (emitLog) {
      this.testDebug(this.kind === 'sse' ? 'delete SSE session' : 'delete http session');
    }
    if (this.sseRes && !this.sseRes.writableEnded) {
      try { this.sseRes.end(); } catch {}
    }
    this.sseRes = undefined;
    await this.browserManager.releaseSession(this);
  }
}

export function parseCliArgs(argv) {
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') continue;
    args.push(token);
  }
  return args;
}

function extractLocalOptionPaths(args, cwd) {
  let storageStatePath;
  let userDataDir;
  let configPath;
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    const match = /^--([a-z-]+)(?:=([\s\S]*))?$/.exec(token);
    if (!match) continue;
    const [, name, inline] = match;
    const val = inline ?? (i + 1 < args.length && !args[i + 1].startsWith('--') ? args[++i] : undefined);
    if (name === 'storage-state' && val) storageStatePath = resolve(cwd, val);
    else if (name === 'user-data-dir' && val) userDataDir = resolve(cwd, val);
    else if (name === 'config' && val) configPath = resolve(cwd, val);
  }
  return { storageStatePath, userDataDir, configPath };
}

function normalizePathSymlink(inputPath) {
  if (!inputPath) return inputPath;
  const abs = resolve(inputPath);
  let cur = abs;
  const suffix = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    suffix.unshift(cur.slice(parent.length + (parent.endsWith('/') ? 0 : 1)));
    cur = parent;
  }
  try {
    const real = realpathSync(cur);
    return suffix.length ? join(real, ...suffix) : real;
  } catch {
    return abs;
  }
}

function buildServerOptions({ args = [], env = process.env, cwd = process.cwd() } = {}) {
  const resolvedCwd = realpathSync(cwd);
  const { storageStatePath, userDataDir, configPath } = extractLocalOptionPaths(args, resolvedCwd);

  // Build env subset that reference-mcp-config accepts.
  const filteredEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === '') continue;
    if (k.startsWith('PLAYWRIGHT_MCP_') && k !== 'PLAYWRIGHT_MCP_PING_TIMEOUT_MS') filteredEnv[k] = v;
    if (k === 'DEBUG' || k === 'DEBUG_COLORS' || k === 'DEBUG_HIDE_DATE' || k === 'PW_LANG_NAME') filteredEnv[k] = v;
  }

  // Handle --storage-state lazily if the file does not exist yet (for retry tests).
  // Also detect --isolated directly because reference-mcp-config treats
  // isolated=true as its unremarkable default and omits it from resolved.config.
  // Normalize symlinked ancestors (e.g. macOS /var -> /private/var) on path flags
  // so they match process.cwd() inside resolveConfig's containment check.
  const PATH_FLAGS = new Set(['config', 'user-data-dir', 'storage-state', 'output-dir']);
  let storageMissing = false;
  let cliIsolated, endpoint;
  const effectiveArgs = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === '--isolated') cliIsolated = true;
    if (token.startsWith('--endpoint=')) {
      const url = new URL(token.slice('--endpoint='.length));
      if (url.protocol !== 'ws:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password)
        throw Error('Expected local Chromium server');
      endpoint = url.href;
      continue;
    }
    const m = /^--([a-z-]+)(=([\s\S]*))?$/.exec(token);
    if (m) {
      const name = m[1];
      const hasInline = m[2] !== undefined;
      const val = hasInline ? m[3] : (i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined);
      if (name === 'storage-state' && val !== undefined) {
        storageMissing = !existsSync(resolve(resolvedCwd, val));
        if (storageMissing) { if (!hasInline) i++; continue; }
      }
      if (PATH_FLAGS.has(name) && val && name !== 'output-dir') {
        const normalized = normalizePathSymlink(resolve(resolvedCwd, val));
        effectiveArgs.push(`--${name}=${normalized}`);
        if (!hasInline) i++;
        continue;
      }
    }
    effectiveArgs.push(token);
  }

  // Use a permissive local loopback origin; mcp_reference.blood allows any
  // loopback URL when inlineOnly is not set.
  const resolved = resolveConfig(
    { args: effectiveArgs, env: filteredEnv, cwd: resolvedCwd },
    { origin: 'http://127.0.0.1', cwd: resolvedCwd, browser: undefined, args: [], caps: [] },
  );

  // If config.json exists, also extract server.port/host/allowedHosts and userDataDir if present.
  let rawConfig = {};
  const normalizedConfigPath = configPath ? normalizePathSymlink(configPath) : undefined;
  if (normalizedConfigPath && existsSync(normalizedConfigPath)) {
    try {
      rawConfig = JSON.parse(readFileSync(normalizedConfigPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {}
  }

  const envIsolatedRaw = filteredEnv.PLAYWRIGHT_MCP_ISOLATED;
  const envIsolated = envIsolatedRaw === '1' || envIsolatedRaw === 'true'
    ? true
    : envIsolatedRaw === '0' || envIsolatedRaw === 'false'
      ? false
      : undefined;
  const host = resolved.config.host ?? rawConfig?.server?.host;
  const port = resolved.config.port ?? rawConfig?.server?.port;
  const allowedHosts = resolved.config.allowedHosts ?? rawConfig?.server?.allowedHosts;
  const isolated = Boolean(cliIsolated ?? envIsolated ?? rawConfig?.isolated ?? rawConfig?.browser?.isolated ?? false);
  const sharedBrowserContext = Boolean(resolved.config.sharedBrowserContext ?? rawConfig?.sharedBrowserContext);
  const idleTimeout = resolved.config.idleTimeout ?? rawConfig?.idleTimeout ?? rawConfig?.timeouts?.idle ?? 0;
  const effectiveUserDataDir = userDataDir
    ? normalizePathSymlink(userDataDir)
    : resolved.config.userDataDir ?? (rawConfig?.userDataDir ? resolve(dirname(normalizedConfigPath ?? resolvedCwd), rawConfig.userDataDir) : undefined);

  return {
    browser: resolved.browser,
    config: { ...resolved.config, endpoint, absoluteCwd: resolvedCwd, baseDir: resolvedCwd },
    host,
    port,
    allowedHosts,
    isolated,
    sharedBrowserContext,
    userDataDir: effectiveUserDataDir,
    storageStatePath: storageStatePath ? normalizePathSymlink(storageStatePath) : undefined,
    storageMissing,
    idleTimeout,
    cwd: resolvedCwd,
  };
}

export async function startMcpHttpServer({
  args = [],
  env = process.env,
  cwd = process.cwd(),
  host: hostOverride,
  port: portOverride,
  allowedHosts: allowedHostsOverride,
  isolated: isolatedOverride,
  sharedBrowserContext: sharedOverride,
  idleTimeout: idleTimeoutOverride,
  userDataDir: userDataDirOverride,
  driverPath = resolveDriverPath(env),
  browserExecutable,
  registerSignalHandlers = false,
} = {}) {
  const opts = buildServerOptions({ args, env, cwd });
  const host = hostOverride ?? opts.host;
  const port = portOverride ?? opts.port ?? 0;
  const isolated = isolatedOverride ?? opts.isolated;
  const sharedBrowserContext = sharedOverride ?? opts.sharedBrowserContext;
  const idleTimeout = idleTimeoutOverride ?? opts.idleTimeout;
  const userDataDir = userDataDirOverride ?? opts.userDataDir;
  const exe = browserExecutable ?? resolveBrowserExecutable(opts.browser, env);
  const debug = createDebugMatcher(env.DEBUG ?? '');
  const testDebug = debug('pw:mcp:test');
  const underTest = isUnderTest(env);

  const browserManager = new BrowserManager({
    driverPath,
    browser: opts.browser,
    browserExecutable: exe,
    cwd: opts.cwd,
    config: opts.config,
    isolated,
    sharedBrowserContext,
    userDataDir,
    storageStatePath: opts.storageStatePath,
    idleTimeout,
    debug,
  });

  const httpSessions = new Map();
  const sseSessions = new Map();
  const sockets = new Set();
  let shuttingDown = false;

  const httpServer = http.createServer();
  httpServer.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolveListen, rejectListen) => {
    httpServer.once('error', rejectListen);
    httpServer.listen({ port, host: !host || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host }, () => {
      httpServer.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = httpServer.address();
  if (!address || typeof address === 'string')
    throw new Error('Could not bind HTTP server socket');

  const displayHost = !host || host === '0.0.0.0' || host === '::'
    ? 'localhost'
    : net.isIPv6(host) ? `[${host}]` : host;
  const url = `http://${displayHost}:${address.port}`;
  const rawAllowedHosts = allowedHostsOverride ?? opts.allowedHosts;
  const allowedHosts = rawAllowedHosts
    ? rawAllowedHosts.map(h => h.toLowerCase())
    : defaultAllowedHosts(host, address.port);
  const allowAnyHost = allowedHosts.includes('*');

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const activeCount = Math.max(browserManager.activeBackendCount(), 0);
    if (activeCount > 0) testDebug(`gracefully closing ${activeCount}`);

    for (const session of [...httpSessions.values()]) {
      session.closed = true;
      clearTimeout(session.heartbeatTimer);
      session.idleTimer?.dispose();
      if (session.sseRes && !session.sseRes.writableEnded) {
        try { session.sseRes.end(); } catch {}
      }
    }
    for (const session of [...sseSessions.values()]) {
      session.closed = true;
      session.idleTimer?.dispose();
      if (session.sseRes && !session.sseRes.writableEnded) {
        try { session.sseRes.end(); } catch {}
      }
    }
    httpSessions.clear();
    sseSessions.clear();

    await browserManager.shutdownAll();
    await new Promise(resolveClose => {
      httpServer.close(() => resolveClose());
      for (const socket of sockets) {
        try { socket.destroy(); } catch {}
      }
    });
  };

  async function handleSseRequest(req, res, parsedUrl) {
    if (req.method === 'POST') {
      const sessionId = parsedUrl.searchParams.get('sessionId');
      if (!sessionId) {
        res.statusCode = 400;
        res.end('Missing sessionId');
        return;
      }
      const session = sseSessions.get(sessionId);
      if (!session) {
        res.statusCode = 404;
        res.end('Session not found');
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.statusCode = err.status ?? 400;
        res.end(err.message);
        return;
      }
      res.statusCode = 202;
      res.end('Accepted');

      const messages = Array.isArray(body) ? body : [body];
      for (const msg of messages) {
        const reply = await session.handleRpcMessage(msg).catch(err =>
          jsonRpcError(msg?.id ?? null, -32603, err instanceof Error ? err.message : String(err)),
        );
        if (reply !== undefined) session.sendServerMessage(reply);
      }
      return;
    }

    if (req.method === 'GET' && parsedUrl.pathname.startsWith('/sse')) {
      const sessionId = crypto.randomUUID();
      const session = new McpSession({
        id: sessionId,
        kind: 'sse',
        browserManager,
        config: opts.config,
        env,
        testDebug,
        onClose: s => sseSessions.delete(s.id),
      });
      sseSessions.set(sessionId, session);
      testDebug('create SSE session');

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
      });
      res.flushHeaders?.();
      session.attachSseResponse(res);
      session.sendEvent('endpoint', `/sse?sessionId=${sessionId}`);

      res.on('close', () => {
        if (!shuttingDown && !session.closed) {
          void session.close({ emitLog: true });
        }
      });
      return;
    }

    res.statusCode = 405;
    res.end('Method not allowed');
  }

  async function handleStreamableRequest(req, res) {
    const rawSessionId = req.headers['mcp-session-id'];
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId : undefined;

    if (sessionId) {
      const session = httpSessions.get(sessionId);
      if (!session) {
        res.statusCode = 404;
        res.end('Session not found');
        return;
      }
      if (req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
        });
        res.flushHeaders?.();
        session.attachSseResponse(res);
        res.on('close', () => {
          if (session.sseRes === res) session.sseRes = undefined;
        });
        return;
      }
      if (req.method === 'DELETE') {
        await session.close({ emitLog: true });
        res.statusCode = 200;
        res.end();
        return;
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          res.statusCode = err.status ?? 400;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(jsonRpcError(null, err.jsonrpcCode ?? -32600, err.message)));
          return;
        }
        if (Array.isArray(body)) {
          const replies = [];
          for (const msg of body) {
            const reply = await session.handleRpcMessage(msg);
            if (reply !== undefined) replies.push(reply);
          }
          if (!replies.length) {
            res.statusCode = 202;
            res.end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': session.id });
          res.end(JSON.stringify(replies));
          return;
        }
        const reply = await session.handleRpcMessage(body);
        if (reply === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': session.id });
        res.end(JSON.stringify(reply));
        return;
      }
      res.statusCode = 405;
      res.end('Method not allowed');
      return;
    }

    if (req.method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        res.statusCode = err.status ?? 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(jsonRpcError(null, err.jsonrpcCode ?? -32600, err.message)));
        return;
      }
      const messages = Array.isArray(body) ? body : [body];
      const hasInit = messages.some(m => m && typeof m === 'object' && m.method === 'initialize');
      if (!hasInit) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonRpcError(null, -32000, 'Bad Request: Server not initialized')));
        return;
      }
      const newSessionId = crypto.randomUUID();
      const session = new McpSession({
        id: newSessionId,
        kind: 'http',
        browserManager,
        config: opts.config,
        env,
        testDebug,
        onClose: s => httpSessions.delete(s.id),
      });
      httpSessions.set(newSessionId, session);
      testDebug('create http session');

      if (Array.isArray(body)) {
        const replies = [];
        for (const msg of body) {
          const reply = await session.handleRpcMessage(msg);
          if (reply !== undefined) replies.push(reply);
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': newSessionId });
        res.end(JSON.stringify(replies));
        return;
      }
      const reply = await session.handleRpcMessage(body);
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': newSessionId });
      res.end(JSON.stringify(reply));
      return;
    }

    res.statusCode = 400;
    res.end('Invalid request');
  }

  httpServer.on('request', async (req, res) => {
    try {
      if (!allowAnyHost) {
        const reqHost = req.headers.host?.toLowerCase();
        if (reqHost && !allowedHosts.includes(reqHost)) {
          res.statusCode = 403;
          res.end(`Access is only allowed at ${allowedHosts.join(', ')}`);
          return;
        }
      }

      const parsedUrl = new URL(req.url || '/', 'http://localhost');
      if (parsedUrl.pathname === '/killkillkill' && underTest) {
        res.statusCode = 200;
        res.end('Killing process');
        if (registerSignalHandlers) {
          process.emit('SIGINT');
        } else {
          void shutdown();
        }
        return;
      }

      if (parsedUrl.pathname.startsWith('/sse') || parsedUrl.pathname === '/messages') {
        await handleSseRequest(req, res, parsedUrl);
      } else {
        await handleStreamableRequest(req, res);
      }
    } catch (err) {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(err instanceof Error ? err.message : String(err));
      } else if (!res.writableEnded) {
        try { res.end(); } catch {}
      }
    }
  });

  if (registerSignalHandlers) {
    const onSignal = () => {
      void shutdown().finally(() => process.exit(0));
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  return {
    url,
    port: address.port,
    host: displayHost,
    allowedHosts,
    httpServer,
    browserManager,
    close: shutdown,
  };
}

function formatStartupBanner(url) {
  return [
    `Listening on ${url}`,
    'Put this in your client config:',
    JSON.stringify({ mcpServers: { playwright: { url: `${url}/mcp` } } }, undefined, 2),
    'For legacy SSE transport support, you can use the /sse endpoint instead.',
  ].join('\n');
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const server = await startMcpHttpServer({
    args,
    env: process.env,
    cwd: process.cwd(),
    registerSignalHandlers: true,
  });
  process.stderr.write(`${formatStartupBanner(server.url)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
