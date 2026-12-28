// Electron owns its main process. Blood attaches to its renderer targets
// through the same CDP transport and default context as other Chromium apps.
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { installEvents } from './events.js';
import { ElectronInspector } from './electron-inspector.js';

class ElectronApplication {
  constructor(child, browser, inspector, order) {
    installEvents(this);
    this.child = child;
    this.inspector = inspector;
    this.ctx = browser.contexts()[0];
    this.ctx.close = () => this.close();
    // A target can arrive before Page.enable has taken effect. Wait for
    // its renderer before callers can navigate and miss the initial commit.
    this.order = order;
    this.ready = new Map();
    const discover = page => {
      const ready = page._refreshDocument().then(() => {
        if (!page.isClosed()) this._emit('window', page);
        return page;
      });
      ready.catch(() => {});
      this.ready.set(page, ready);
      page.once('close', () => this.ready.delete(page));
    };
    this.ctx.on('page', discover);
    for (const page of this.ctx.pages()) discover(page);
    inspector.onConsole = message => this._emit('console', message);
  }
  context() { return this.ctx; }
  process() { return this.child; }
  windows() {
    const rank = page => this.order.get(page.mainFrame()._id) ?? Infinity;
    return this.ctx.pages().sort((a, b) => rank(a) - rank(b));
  }
  async firstWindow(options) {
    if (this.ready.size) await Promise.all(this.ready.values());
    return this.windows()[0] ?? this.waitForEvent('window', options);
  }
  async evaluate(fn, arg) {
    try { return await this.inspector.call(fn, this.inspector.electron, arg); }
    catch (error) {
      // app.quit() can terminate the runtime before it sends its reply.
      if (error.code === 'INSPECTOR_CLOSED' && await this.finished === 0) return;
      throw error;
    }
  }
  evaluateHandle(fn, arg) { return this.inspector.call(fn, this.inspector.electron, arg, true); }
  async browserWindow(page) {
    if (!this.windows().includes(page)) throw Error('Unknown Electron window');
    await this.ready.get(page);
    return this.evaluateHandle(({BrowserWindow, webContents}, id) =>
      BrowserWindow.fromWebContents(webContents.fromDevToolsTargetId(id)), page.mainFrame()._id);
  }
  close() {
    if (!this.closing) {
      this.closing = Promise.resolve().then(() => this.stopCapture?.()).finally(async () => {
        this.evaluate(({app}) => app.quit()).catch(() => this.child.kill());
        const timer = setTimeout(() => this.child.kill('SIGKILL'), 3000);
        try { await this.finished; }
        finally { clearTimeout(timer); }
      });
    }
    return this.closing;
  }
}

// A window created before CDP attaches has no renderer until its
// first load. Inspector.enable reports such a target as crashed.
async function initialTargets({webContents}) {
  const contents = webContents.getAllWebContents().sort((a, b) => a.id - b.id);
  await Promise.all(contents.map(view => {
    if (view.getURL() && !view.isLoadingMainFrame()) return;
    return new Promise(resolve => {
      const done = () => {
        view.off('did-stop-loading', done);
        view.off('destroyed', done);
        resolve();
      };
      view.once('did-stop-loading', done);
      view.once('destroyed', done);
    });
  }));
  return contents.filter(view => !view.isDestroyed()).map(view => view.getOrCreateDevToolsTargetId());
}

export async function launchElectron(chromium, {executablePath, args = [], env = process.env, tracesDir, timeout = 10000}) {
  if (args.some(arg => typeof arg !== 'string' || arg.startsWith('-')))
    throw Error('Electron fixture arguments cannot include switches');
  const profile = await mkdtemp(join(tmpdir(), 'blood-electron-'));
  const flags = ['--enable-sandbox', '--inspect=127.0.0.1:0', '--remote-debugging-port=0', '--user-data-dir=' + profile];
  if (args.length) flags.push('--require', fileURLToPath(new URL('./electron-preload.cjs', import.meta.url)));
  const childEnv = {...env, XDG_CONFIG_HOME:profile, XDG_CACHE_HOME:profile};
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.ELECTRON_DISABLE_SANDBOX;
  delete childEnv.NODE_OPTIONS;
  const deadline = Date.now() + timeout;
  let child, browser, app, timer, finished;
  const inspector = new ElectronInspector();
  try {
    child = spawn(executablePath, [...flags, ...args], {env:childEnv, stdio:['ignore', 'ignore', 'pipe']});
    const kill = () => child.kill('SIGKILL');
    process.once('exit', kill);
    const endpoints = Promise.withResolvers();
    const lines = createInterface({input:child.stderr});
    let main, renderer;
    lines.on('line', line => {
      main ??= /^Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/[\w-]+)$/.exec(line)?.[1];
      renderer ??= /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/.exec(line)?.[1];
      if (main && renderer) endpoints.resolve();
      if (line.startsWith('Waiting for the debugger to disconnect')) inspector.close();
    });
    finished = new Promise(resolve => child.once('close', resolve)).then(async code => {
      process.off('exit', kill);
      inspector.close();
      await browser?.close().catch(() => {});
      await rm(profile, {recursive:true, force:true, maxRetries:5});
      app?._emit('close', app);
      return code;
    });
    const failure = new Promise((_, reject) => {
      child.once('error', reject);
      finished.then(code => reject(Error('Electron exited during launch: ' + code)), reject);
      if (timeout) timer = setTimeout(() => reject(Error('Electron launch timed out')), timeout);
    });
    await Promise.race([endpoints.promise, failure]);
    await Promise.race([inspector.connect(main), failure]);
    const targets = await Promise.race([inspector.call(initialTargets, inspector.electron), failure]);
    browser = await chromium.connectOverCDP(renderer, {
      isLocal:true, timeout:timeout && Math.max(1, deadline - Date.now()), tracesDir,
    });
    if (child.exitCode !== null || child.signalCode !== null || !browser.isConnected()) {
      await browser.close().catch(() => {});
      throw Error('Electron exited during attachment');
    }
    app = new ElectronApplication(child, browser, inspector, new Map(targets.map((id, i) => [id, i])));
    app.ctx._tracesDir = tracesDir;
    app.finished = finished;
    browser.once('disconnected', () => {
      if (child.exitCode === null && child.signalCode === null) void app.close().catch(() => {});
    });
    return app;
  } catch (error) {
    child?.kill('SIGKILL');
    if (finished) await finished;
    else await rm(profile, {recursive:true, force:true});
    throw error;
  } finally { clearTimeout(timer); }
}
