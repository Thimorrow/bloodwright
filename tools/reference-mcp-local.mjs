// Reviewed MCP fixtures needing a BrowserContext or a shared debugger. These
// tools operate on the Blood client directly and never evaluate host code.
import { join, relative, dirname, resolve, sep } from 'node:path';
import { access, constants, mkdir, writeFile, unlink, realpath } from 'node:fs/promises';
import { chromium } from '../client/index.js';
import { bindingOwner } from '../client/browser-server.js';
import { findServer } from '../client/cli/registry.js';
import { actionCode } from '../client/recorder/codegen.js';
import { runServers } from './reference-mcp-library.mjs';

export function localOptions(options, root) {
  const browser = options.config?.browser;
  let bind = browser?.bind, endpoint = browser?.remoteEndpoint;
  const args = (options.args ?? []).filter(arg => {
    if (arg === '--bind') bind = options.clientName ?? 'test';
    else if (arg.startsWith('--bind=')) bind = arg.slice(7);
    else if (arg.startsWith('--endpoint=')) endpoint = arg.slice(11);
    else return true;
    return false;
  });
  if (!bind && !endpoint) return {options};
  // Plain BrowserServer endpoints go through the native adapter, which
  // validates them against the fixture's live endpoint set and applies state.
  if (!bind && typeof endpoint === 'string' && endpoint === browser?.remoteEndpoint &&
      endpoint.startsWith('ws://') && !runServers.has(endpoint)) return {options};
  const headers = endpoint?.headers ?? browser?.remoteHeaders;
  const config = structuredClone(options.config);
  if (config?.browser) {
    delete config.browser.bind;
    delete config.browser.remoteEndpoint;
    delete config.browser.remoteHeaders;
  }
  const registry = join(root, 'registry');
  const env = {...options.env};
  const dashboardTitle = env.PWTEST_DASHBOARD_APP_BIND_TITLE;
  if (bind || (endpoint === 'default' && dashboardTitle)) {
    if (env.PWTEST_SERVER_REGISTRY !== registry) throw Error('Expected a disposable CLI registry');
    for (const key of Object.keys(env)) if (key.startsWith('PWTEST_')) delete env[key];
  }
  return {options:{...options, args, config, env}, dashboardTitle, bind, registry, endpoint:endpoint?.endpoint ?? endpoint, headers};
}

const recorders = new WeakMap();
function response(sections, isError = false) {
  const text = Object.entries(sections).map(([name,value]) => '### ' + name + '\n' + value).join('\n');
  return {content:[{type:'text', text}], isError};
}
const result = value => response({Result:value});
const code = line => '```js\n' + line + '\n```';
const actionText = (action, language) => actionCode({alias:'page', action, signals:{}}, language);

export function localClient({browser:engine, config, cwd, local, root, responseRoots}) {
  let browser, context, page, owned = true, recording, tracing, video, ready;
  const crashed = new WeakSet();
  let consoleFile, actions;
  const contexts = new Map(), messages = [];
  const output = config.outputDir ? cwd : join(cwd, '.playwright-mcp');
  const language = config.codegen ?? 'javascript';

  async function initialize() {
    if ((cwd !== root && !cwd.startsWith(root + sep)) || await realpath(cwd) !== cwd)
      throw Error('Expected output in the disposable test directory');
    if (engine !== 'chromium') throw Error('Local context tools require Chromium');
    if (config.executablePath && config.executablePath !== process.env.CHROMIUM)
      throw Error('Failed to launch unapproved executable ' + config.executablePath);
    if (config.recordVideo && local.browsersPath) {
      const binary = process.platform === 'darwin' ? 'ffmpeg-mac' : 'ffmpeg-linux';
      const file = resolve(cwd, local.browsersPath, 'ffmpeg-1013', binary);
      if (!file.startsWith(root + sep)) throw Error('Expected browser path under the fixture root');
      try { await access(file, constants.X_OK); }
      catch { throw Error('FFmpeg is not installed at ' + file); }
      const {ffmpegPath} = await import('../client/video.js');
      if (await realpath(file) !== await realpath(ffmpegPath())) throw Error('Expected the pinned FFmpeg executable');
    }
    if (local.endpoint === 'default') {
      if (process.env.PWTEST_SERVER_REGISTRY !== local.registry) throw Error('Missing local registry');
      const server = await findServer(local.endpoint);
      browser = bindingOwner(server.endpoint);
      if (!browser) throw Error('Expected browser bound by this fixture');
      owned = false;
      context = browser.contexts()[0];
    } else if (local.endpoint) {
      if (!runServers.has(local.endpoint)) throw Error('Expected fixture server');
      const name = local.headers?.['x-playwright-browser'];
      if (name !== 'chromium') throw Error("Expected x-playwright-browser: chromium when reading 'launch' settings");
      browser = await chromium.connect(local.endpoint, {headers:local.headers});
    } else if (config.userDataDir || (config.recordVideo && !config.isolated)) {
      const ignore = config.ignoreDefaultArgs ?? [];
      if (!Array.isArray(ignore) || ignore.some(arg => arg !== '--password-store=basic'))
        throw Error('Unsupported ignored browser argument');
      context = await chromium.launchPersistentContext(config.userDataDir ?? '', {
        recordVideo:config.recordVideo, ignoreDefaultArgs:[...ignore, '--disable-extensions'],
      });
      browser = context.browser();
    } else {
      browser = await chromium.launch();
    }
    if (local.bind) {
      const previous = process.env.PWTEST_SERVER_REGISTRY;
      process.env.PWTEST_SERVER_REGISTRY = local.registry;
      try { await browser.bind(local.bind, {workspaceDir:root}); }
      finally {
        if (previous === undefined) delete process.env.PWTEST_SERVER_REGISTRY;
        else process.env.PWTEST_SERVER_REGISTRY = previous;
      }
    }
    context ??= await browser.newContext({recordVideo:config.recordVideo});
    contexts.set('', context);
    page = context.pages()[0] ?? await context.newPage();
    if (local.pageActions) {
      const {pageActions} = await import('./reference-page-actions.mjs');
      actions = pageActions(page, root, config.origin);
    } else page.on('console', msg => messages.push(msg.text()));
    for (const path of config.initScript ?? []) await context.addInitScript({path});
    if (config.initPage) {
      const {initializePage} = await import('./reference-mcp-init.mjs');
      await initializePage(page, config.initPage);
    }
  }

  async function snapshot(inline, line) {
    const snapshot = await page.ariaSnapshot({mode:'ai'});
    const title = await page.title();
    const sections = {Page:'- Page URL: ' + page.url() + (title ? '\n- Page Title: ' + title : '')};
    if (consoleFile) sections.Events = 'New console entries: ' + consoleFile;
    if (line) sections['Ran Playwright code'] = code(line);
    if (inline) sections.Snapshot = '```yaml\n' + snapshot + '\n```';
    else {
      await mkdir(output, {recursive:true});
      const file = join(output, 'page-' + Date.now() + '.yml');
      await writeFile(file, snapshot, {flag:'wx'});
      sections.Snapshot = '[Snapshot](' + relative(cwd,file) + ')';
    }
    return response(sections);
  }

  async function crash(target, url) {
    const [, error] = await Promise.all([
      target.waitForEvent('crash', {timeout:8000}),
      target.goto(url, {timeout:8000}).catch(error => error),
    ]);
    crashed.add(target);
    if (target === page) {
      await target.close();
      page = await context.newPage();
      consoleFile = 'console-' + Date.now() + '.log';
      await writeFile(join(root, consoleFile), 'Page crashed and was reset to ' + page.url() + '.\n', {flag:'wx'});
    }
    return error;
  }

  async function navigate(url) {
    if (local.crash && url === 'chrome://crash') {
      const error = await crash(page, url);
      throw error instanceof Error ? error : Error('Renderer crashed during navigation');
    }
    if (new URL(url).origin !== config.origin && !(url === 'chrome://version' && config.userDataDir))
      throw Error('Expected local fixture page');
    await page.goto(url);
    const action = {name:'navigate', url};
    record(action);
    return snapshot(false, actionText(action, language));
  }

  function record(action) {
    for (const list of recorders.get(page.context()) ?? []) list.push(action);
  }

  async function stopTrace() {
    if (!tracing) throw Error('Tracing is not started');
    const {unpackTrace} = await import('../client/cli/tools.js');
    const dir = join(output, 'traces');
    await mkdir(join(dir, 'screencast'), {recursive:true});
    const links = [];
    for (const [label, ctx] of contexts) {
      const stem = join(dir, 'trace-' + tracing + (label ? '-' + label : ''));
      const path = stem + '.zip';
      await ctx.tracing.stop({path});
      await unpackTrace(path);
      await unlink(path);
      // Blood traces contain no external source stack table.
      await writeFile(stem + '.stacks', JSON.stringify({files:[], stacks:[]}));
      links.push('- [Trace' + (label ? ' (isolatedContext: ' + label + ')' : '') + '](' + relative(root, stem + '.trace') + ')');
    }
    tracing = undefined;
    return result(links.join('\n'));
  }

  const disconnect = new AbortController();
  let dashboard;
  async function call(name, args, signal) {
    await (ready ??= initialize());
    switch (name) {
      case 'browser_navigate': return navigate(args.url);
      case 'browser_snapshot': return snapshot(true);
      case 'browser_console_messages':
        if (actions) return result(actions.messages(args));
        return result(messages.join('\n'));
      case 'browser_take_screenshot': {
        await mkdir(output, {recursive:true});
        const file = join(output, 'page-' + Date.now() + '.png');
        await page.screenshot({path:file});
        return result('[Screenshot](' + relative(root, file) + ')');
      }
      case 'browser_close':
        await close();
        return response({'Ran Playwright code':code('await browser.close();')});
      case 'browser_run_code_unsafe': {
        if (actions) {
          try { return response(await actions.execute(args)); }
          catch (error) { return response({Error:String(error)}, true); }
        }
        if (!local.crash) throw Error('Unsupported code execution');
        const {crashNavigation} = await import('./reference-mcp-crash.mjs');
        const {newPage, url} = crashNavigation(args.code);
        await crash(newPage ? await context.newPage() : page, url);
        return result('Crash observed');
      }
      case 'browser_tabs': {
        if (args.action === 'list') {
          const tabs = await Promise.all(context.pages().map(async (tab, i) => {
            const failed = crashed.has(tab);
            const title = failed ? '' : await tab.title();
            return '- ' + i + ': ' + (tab === page ? '(current) ' : '') + '[' + title + '](' + tab.url() + ')' + (failed ? ' [crashed]' : '');
          }));
          return result(tabs.join('\n'));
        }
        const label = args.isolatedContext;
        if (args.action !== 'new' || !/^[\w-]+$/.test(label ?? '') || contexts.has(label)) throw Error('Expected new isolated context');
        const ctx = await browser.newContext();
        contexts.set(label, ctx);
        if (tracing) await ctx.tracing.start({screenshots:true, snapshots:true});
        page = await ctx.newPage();
        return args.url ? navigate(args.url) : snapshot(true);
      }
      case 'browser_start_tracing':
        if (!config.tracing || tracing) throw Error('Tracing disabled or already started');
        for (const ctx of contexts.values()) await ctx.tracing.start({screenshots:true, snapshots:true});
        tracing = Date.now();
        return result('Trace recording started');
      case 'browser_stop_tracing': return stopTrace();
      case 'browser_evaluate':
        // Page expressions execute only inside the synthetic browser document.
        return result(JSON.stringify(await page.evaluate('(' + args.function + ')()')));
      case 'browser_click':
      case 'browser_type': {
        const locator = page.getByRef(args.target);
        const {resolvedSelector:selector} = await page._resolveSelector('aria-ref=' + args.target);
        const action = name === 'browser_click' ? {name:'click', selector, button:'left', clickCount:1} :
          {name:'fill', selector, text:args.text};
        if (action.name === 'click') await locator.click();
        else await locator.fill(args.text);
        record(action);
        return response({'Ran Playwright code':code(actionText(action, language))});
      }
    }
    if (!config.devtools) throw Error('Devtools capability required');
    switch (name) {
      case 'browser_annotate': {
        if (!local.dashboardTitle || !(local.bind || local.endpoint === 'default'))
          throw Error('Expected a local dashboard binding');
        const {openAnnotationDashboard} = await import('./reference-annotation-dashboard.mjs');
        const editor = await (dashboard ??= openAnnotationDashboard(root, local.dashboardTitle, () => page));
        const active = signal ? AbortSignal.any([signal, disconnect.signal]) : disconnect.signal;
        return result(await editor.annotate(active));
      }
      case 'browser_resume': {
        const dbg = context.debugger;
        await new Promise((resolve, reject) => {
          const done = () => {
            if (!context.isClosed() && !dbg.pausedDetails()) return;
            context.off('close', done);
            dbg.off('pausedstatechanged', done);
            resolve();
          };
          context.on('close', done);
          dbg.on('pausedstatechanged', done);
          dbg.resume().catch(reject);
        });
        return result('Resumed');
      }
      case 'browser_highlight':
        await page.getByRef(args.target).highlight({style:args.style});
        return result('Highlighted ' + args.element);
      case 'browser_hide_highlight':
        if (!args.target) {
          await page.hideHighlight();
          return result('Hid page highlight');
        }
        await page.getByRef(args.target).hideHighlight();
        return result('Hid highlight for ' + args.element);
      case 'browser_start_recording':
        if (recording) throw Error('Recording is already in progress');
        recording = [];
        if (!recorders.has(context)) recorders.set(context, new Set());
        recorders.get(context).add(recording);
        return result('Recording started');
      case 'browser_stop_recording': {
        if (!recording) throw Error('No recording in progress');
        const actions = recording;
        recorders.get(context).delete(recording);
        recording = undefined;
        if (!actions.length) return result('No actions were recorded.');
        return result(['Recording stopped. Recorded actions:', '', '```' + (language === 'javascript' ? 'js' : language),
          ...actions.map(action => actionText(action, language)), '```'].join('\n'));
      }
      case 'browser_start_video': {
        if (video) throw Error('Video recording is already started');
        await mkdir(output, {recursive:true});
        const path = args.filename ? resolve(root, args.filename) : join(output, 'video-' + Date.now() + '.mp4');
        if (![root, output].includes(dirname(path)) || await realpath(dirname(path)) !== dirname(path) ||
            !/\.(mp4|webm)$/.test(path)) throw Error('Expected a local video file');
        await writeFile(path, '', {flag:'wx'});
        try { await page.screencast.start({path, fps:args.fps}); }
        catch (error) { await unlink(path); throw error; }
        video = path;
        return result('Video recording started.');
      }
      case 'browser_stop_video':
        if (!video) return result('No videos were recorded.');
        await page.screencast.stop();
        const link = relative(root, video);
        video = undefined;
        return result('- [Video](' + link + ')');
      case 'browser_video_show_actions':
        await page.screencast.showActions(args);
        return result('Action annotations enabled.');
      case 'browser_video_hide_actions':
        await page.screencast.hideActions();
        return result('Action annotations disabled.');
      default: throw Error('Unsupported local tool ' + name);
    }
  }

  async function close() {
    disconnect.abort();
    if (recording) recorders.get(context)?.delete(recording);
    if (owned && browser) {
      const closing = browser;
      browser = undefined;
      await closing.close();
    }
  }
  return {close, async dispose() {
    try { await close(); }
    finally { if (dashboard) await (await dashboard).dispose(); }
  }, async callTool({name, arguments:args = {}}, schema, options) {
    try {
      const reply = await call(name, args, options?.signal);
      responseRoots.set(reply, cwd);
      return reply;
    }
    catch (error) { return response({Error:error.message}, true); }
  }};
}
