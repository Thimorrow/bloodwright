// Owns one native browser and serves commands over a private socket or Windows named pipe.
import { appendFileSync, chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import * as engines from '../index.js';
import { bindArguments, commands } from './commands.js';
import { resolveConfig } from './config.js';
import { channelEndpoint, channelName, connectHint, isEndpointURL, managedProfile, root, sessionFiles, socketPath, version } from './registry.js';
import { errorText, Response } from './response.js';
import { dashboardCommand } from './dashboard-browser.js';
import { Session } from './session.js';
import { clears, modalNames, tools, withoutPage } from './tools.js';

const {name, cwd, workspace, options} = JSON.parse(process.argv[2]);
const attached = options.cdp !== undefined || options.endpoint !== undefined;
if (process.platform === 'win32') {
  process.env.BLOOD_WINDOWS_NODE = process.execPath;
  process.env.BLOOD_WINDOWS_PIPE = join(root, 'client/windows-pipe.mjs');
}
const driverPath = process.env.BLOOD_DRIVER || join(root, 'form-test');

// The browser belongs to someone else. Closing the connection leaves it running.
async function attach(config) {
  const {cdp, endpoint} = options;
  if (cdp?.startsWith('extension://') && process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
    const profile = cdp.split('/')[3] ?? 'Default';
    return engines.chromium.connectOverCDP(cdp, {driverPath, noDefaults:true, timeout:12000,
      _referenceExtension:{directory:process.env.PWTEST_EXTENSION_USER_DATA_DIR, profile, name, title:name,
        group:options['tab-group'], color:options['session-color']}});
  }
  if (endpoint) return engines.chromium.connect(endpoint, {driverPath});
  if (isEndpointURL(cdp)) return engines.chromium.connectOverCDP(cdp, {driverPath});
  try {
    const browser = await engines.chromium.connectOverCDP(channelEndpoint(cdp), {driverPath});
    config.browser.launchOptions.channel = channelName(cdp);
    return browser;
  } catch (error) {
    throw Error(`Could not connect to ${cdp}: ${error.message}\n${connectHint}`);
  }
}

// Same markers as Playwright's browser log, so a forced kill can be told apart.
function logBrowser(text) {
  const {DEBUG, DEBUG_FILE} = process.env;
  if (DEBUG_FILE && /(^|[\s,])(pw:(browser|\*)|\*)($|[\s,])/.test(DEBUG ?? ''))
    try { appendFileSync(DEBUG_FILE, `pw:browser ${text}\n`); } catch {}
}

async function launch(config) {
  const {browserName, launchOptions:{executablePath, args}} = config.browser;
  if (executablePath && !existsSync(executablePath)) throw Error(`Failed to launch ${browserName}: executable doesn't exist at ${executablePath}`);
  const launch = {executablePath, ...(args ? {args} : {}), driverPath};
  if (!config.browser.isolated) {
    config.browser.userDataDir ??= managedProfile(workspace, name, true, config.browser.launchOptions.channel);
    const context = await engines[browserName].launchPersistentContext(config.browser.userDataDir,
      {acceptDownloads:true, ...config.browser.contextOptions, ...launch});
    return context.browser();
  }
  return engines[browserName].launch(launch);
}

async function run(session, {command:name, positional, options, cwd, raw, json}) {
  const response = new Response(session, {cwd, raw, json});
  const command = commands.get(name);
  try {
    const params = bindArguments(command, positional, options);
    const tab = withoutPage.has(name) ? session.tab : await session.ensureTab();
    const modal = tab?.modal;
    if (clears[name] && modal?.type !== clears[name]) response.error(`${name} requires an open ${modalNames[clears[name]]}.`);
    else if (modal && !clears[name]) response.error(`${name} is blocked by an open ${modal.description}; run ${modal.clearedBy} first.`);
    else {
      await tools[name](session, tab, params, response);
      if (session.recording && !response.errors.length && name !== 'recording-start' && name !== 'recording-stop' && response.code.length)
        session.recordedActions.push(...response.code);
    }
  } catch (error) {
    // A failed command reports only its error, not code that did not complete.
    response.results = [];
    response.code = [];
    response.snapshot = undefined;
    response.error(errorText(error));
  }
  return await response.render();
}

async function main() {
  const config = resolveConfig({cwd, workspace, options:attached ? {...options, browser:'chromium'} : options});
  if (attached) Object.assign(config.browser, {isolated:false, userDataDir:undefined, launchOptions:{headless:true}});
  const {dir, file} = sessionFiles(workspace, name);
  const socketFile = socketPath(file);
  const namedPipe = process.platform === 'win32';
  const browser = await (attached ? attach : launch)(config);
  const session = new Session(browser, config);
  // Some browser failures only show up with the first page. Report them from open.
  await session.context();
  await session.ensureTab();
  process.on('unhandledRejection', error => {
    if (session.fail) session.fail(error);
    else console.error(errorText(error));
  });

  let idle, stopping, tail = Promise.resolve();
  const stop = () => stopping ??= (async () => {
    clearTimeout(idle);
    server.close();
    rmSync(file, {force:true});
    if (!namedPipe) rmSync(socketFile, {force:true});
    logBrowser(attached ? '<disconnect start>' : '<gracefully close start>');
    let timer;
    const closed = await Promise.race([browser.close().then(() => true, () => false),
      new Promise(done => { timer = setTimeout(done, 30000, false); })]);
    clearTimeout(timer);
    // Exiting drops the driver, which takes a launched browser down with it.
    if (!closed && !attached) logBrowser('<forcefully close>');
  })();
  const exit = () => stop().finally(() => process.exit());
  const wait = () => {
    clearTimeout(idle);
    if (config.timeouts.idle) idle = setTimeout(exit, config.timeouts.idle);
  };
  const handle = async message => {
    if (message.method === 'pid') return {pid:process.pid};
    if (message.method === 'stop') {
      if (message.closeTabs && options.cdp?.startsWith('extension://'))
        for (const tab of [...session.tabs]) await tab.page.close();
      await stop();
      return {};
    }
    if (stopping) throw Error('Session closed');
    if (message.method === 'dashboard') return dashboardCommand(browser, message);
    // A command in progress is not idle time.
    clearTimeout(idle);
    try {
      if (message.method === 'annotationCapture') {
        const page = session.tab?.page;
        if (!page) throw Error('No active page');
        return {url:page.url(), title:await page.title(), png:(await page.screenshot()).toString('base64')};
      }
      return await run(session, message);
    }
    finally { session.stopWaiting?.(); session.fail = undefined; wait(); }
  };
  const server = createServer(socket => {
    let text = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      if (text.length > 16 * 1024 * 1024) return socket.destroy();
      if (!text.endsWith('\n')) return;
      socket.pause();
      let message;
      try { message = JSON.parse(text); }
      catch { return socket.destroy(); }
      text = '';
      // Commands from separate terminals run in arrival order.
      const reply = tail.then(() => handle(message)).catch(error => ({error:error.message}));
      tail = reply;
      void reply.then(value => socket.end(JSON.stringify(value) + '\n', () => { if (stopping) exit(); }));
    });
  });
  if (!namedPipe) rmSync(socketFile, {force:true});
  await new Promise((done, reject) => server.once('error', reject).listen(socketFile, done));
  if (!namedPipe) chmodSync(socketFile, 0o600);

  mkdirSync(dir, {recursive:true, mode:0o700});
  const {browserName, launchOptions} = config.browser;
  const {userDataDir} = config.browser;
  writeFileSync(file, JSON.stringify({name, version, timestamp:Date.now(), socketPath:socketFile,
    dashboardTitle:process.env.PWTEST_DASHBOARD_APP_BIND_TITLE,
    cli:userDataDir ? {persistent:true} : {}, workspaceDir:workspace, ...(attached && {attached}),
    browser:{browserName, launchOptions, userDataDir}}, null, 2), {mode:0o600});
  browser.on('disconnected', exit);
  // Nobody can reach this process after its socket disappears.
  setInterval(() => { if (!existsSync(namedPipe ? file : socketFile)) exit(); }, 1000).unref();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, exit);
  wait();
  process.stdout.write('ready\n');
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
