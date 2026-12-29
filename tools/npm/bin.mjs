#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { windowsEnvironment } from './windows.mjs';
import { createRequire, enableCompileCache } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const root = import.meta.dirname;
const native = join(root,'native',process.platform + '-' + process.arch);
const [command, ...args] = process.argv.slice(2);
const engines = ['chromium','firefox','webkit'];
const usage = 'Usage: bloodwright install [chromium|firefox|webkit|blood] | test [options] [files...] | merge-reports [options] [dir] | cli [args...] | codegen [args...] | agent [engine] | mcp [engine] [--origin URL]';
function fail(message) {
  console.error(message);
  process.exit(2);
}
if (!command || ['help','--help','-h'].includes(command)) {
  console.log(usage);
  process.exit(0);
}
const env = process.env;
const windows = process.platform === 'win32';
const binary = name => join(native, name + (windows ? '.exe' : ''));
const cache = windows ? env.LOCALAPPDATA || join(homedir(),'AppData','Local') : process.platform === 'darwin' ? join(homedir(),'Library/Caches') : env.XDG_CACHE_HOME || join(homedir(),'.cache');
env.PW_BROWSER_DIR = resolve(env.PW_BROWSER_DIR || join(cache,'ms-playwright'));
env.BLOOD_DRIVER ||= binary('form-test');
env.BLOOD_API_DRIVER ||= binary('api');
env.BLOOD_RUNNER = binary('runner');
if (windows) windowsEnvironment(env, root, env.PW_BROWSER_DIR);
else env.PATH = join(root,'libexec') + ':' + env.PATH;
function launch(program, ...argv) {
  if (windows) {
    const child = spawn(program, argv, {stdio:'inherit', env});
    child.once('error', error => { console.error(error.message); process.exitCode = 1; });
    child.once('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1); });
    return;
  }
  // Replace this process so signals and exit codes reach the actual CLI.
  process.execve('/bin/sh', ['sh','-ec','. "$1"; shift; exec "$@"','bloodwright',
    join(root,'tools/engines.sh'),program,...argv],env);
}
function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); }
  catch { return false; }
}
// The same search as tools/engines.sh, without starting a shell.
function findEngines() {
  const mac = process.platform === 'darwin', arm = process.arch === 'arm64';
  const shells = mac ? arm ? ['mac-arm64','mac-x64'] : ['mac-x64'] : [arm ? 'linux-arm64' : 'linux64'];
  const osCache = mac ? env.HOME && join(env.HOME,'Library/Caches/ms-playwright') :
    env.XDG_CACHE_HOME ? join(env.XDG_CACHE_HOME,'ms-playwright') : env.HOME && join(env.HOME,'.cache/ms-playwright');
  const roots = [env.PW_BROWSER_DIR, env.PLAYWRIGHT_BROWSERS_PATH === '0' ? '' : env.PLAYWRIGHT_BROWSERS_PATH,
    resolve('.reference/browsers'), osCache].filter(Boolean);
  const listings = new Map();
  const list = root => {
    if (!listings.has(root)) {
      let names = [];
      try { names = readdirSync(root); } catch {}
      listings.set(root, names);
    }
    return listings.get(root);
  };
  function find(key, prefix, pinned, files) {
    if (env[key]) return;
    const inside = (root, name) => files.map(file => join(root,name,file)).find(executable);
    // Prefer the pinned revision in any root, then the newest one in the first root with a match.
    for (const root of roots) {
      const path = inside(root, prefix + '-' + pinned);
      if (path) { env[key] = path; return; }
    }
    for (const root of roots) {
      const names = list(root).filter(name => name.startsWith(prefix + '-') && /^\d+$/.test(name.slice(prefix.length + 1)))
        .sort((a,b) => b.slice(prefix.length + 1) - a.slice(prefix.length + 1));
      for (const name of names) {
        const path = inside(root, name);
        if (path) { env[key] = path; return; }
      }
    }
  }
  find('CHROMIUM','chromium_headless_shell',1260,[...shells.map(p => 'chrome-headless-shell-' + p + '/chrome-headless-shell'),
    ...shells.map(p => 'chrome-' + p + '/headless_shell'), ...mac ? [] : ['chrome-linux/headless_shell']]);
  find('BLOOD_CHROMIUM_FULL','chromium',1260, mac ?
    shells.map(p => 'chrome-' + p + '/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing') :
    [...shells,'linux'].map(p => 'chrome-' + p + '/chrome'));
  if (env.BLOOD_CHROMIUM_FULL) {
    env.CHROMIUM ||= env.BLOOD_CHROMIUM_FULL;
    env.CHROMIUM_HEADED ||= env.BLOOD_CHROMIUM_FULL;
  }
  find('FIREFOX','firefox',1589,[mac ? 'firefox/Nightly.app/Contents/MacOS/firefox' : 'firefox/firefox']);
  find('WEBKIT','webkit',2413,['pw_run.sh']);
  find('BLOOD_FFMPEG','ffmpeg',1013,[mac ? 'ffmpeg-mac' : 'ffmpeg-linux']);
  if (!env.BLOOD_BROWSER) {
    const xdgCache = env.XDG_CACHE_HOME ? join(env.XDG_CACHE_HOME,'ms-playwright') : env.HOME && join(env.HOME,'.cache/ms-playwright');
    const bloodRoots = [...roots, mac && xdgCache].filter(Boolean);
    const path = bloodRoots.map(root => join(root,'blood-browser-0.1.12/blood-browser')).find(executable);
    if (path) env.BLOOD_BROWSER = path;
  }
  env.PLAYWRIGHT_BROWSERS_PATH ||= env.PW_BROWSER_DIR;
}
// Run a Node entry point in this process instead of starting a second one.
async function load(file, ...argv) {
  const path = join(root,file);
  if (windows) return launch(process.execPath, path, ...argv);
  findEngines();
  // Workers of a configured project already use this folder. Do not set the
  // environment variable, which web servers and other children would inherit.
  if (!env.NODE_V8_COVERAGE) enableCompileCache(join(root,'.blood/node-cache'));
  process.argv = [process.execPath, path, ...argv];
  await import(pathToFileURL(path).href);
}
switch (command) {
  case 'install': {
    if (args.some(arg => arg !== 'blood' && !engines.includes(arg))) fail(usage);
    // Blood Browser is experimental, so only install it when asked by name.
    if (args.includes('blood')) {
      const {status} = spawnSync(process.execPath, [join(root,'client/install-blood-browser.mjs')],
        {stdio:'inherit', env:{...env, NODE_USE_ENV_PROXY:'1'}});
      if (status !== 0) process.exit(status ?? 1);
    }
    const rest = args.filter(arg => arg !== 'blood');
    if (args.length && !rest.length) break;
    const core = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'));
    env.PLAYWRIGHT_BROWSERS_PATH = env.PW_BROWSER_DIR;
    launch(process.execPath, join(core,'cli.js'),'install','--only-shell',...rest.length ? rest : engines);
    break;
  }
  case 'merge-reports':
    await load('client/merge-reports.mjs',...args);
    break;
  case 'test':
    await load('client/project-cli.mjs',process.cwd(),...args);
    break;
  case 'cli':
  case 'codegen':
    await load(command === 'cli' ? 'client/cli/main.js' : 'client/codegen-cli.mjs',...args);
    break;
  case 'agent':
  case 'mcp': {
    delete env.BLOOD_MCP_REFERENCE;
    delete env.BLOOD_MCP_ORIGIN;
    const [engine = 'chromium',flag,origin] = args;
    if (engine !== 'blood' && !engines.includes(engine)) fail(usage);
    if (engine === 'blood') {
      const {browserExecutablePath, findExecutable} = await import('./client/browser-types.js');
      if (!findExecutable(browserExecutablePath('blood'))) fail('Run bloodwright install blood or set BLOOD_BROWSER');
    }
    if (args.length > 1) {
      if (command !== 'mcp' || args.length !== 3 || flag !== '--origin' ||
          !/^https?:\/\/(localhost|127\.0\.0\.1):[1-9]\d{0,4}$/.test(origin) ||
          Number(origin.split(':').at(-1)) > 65535) fail(usage);
      env.BLOOD_MCP_ORIGIN = origin;
    }
    env.BLOOD_AGENT = command === 'mcp' ? 'mcp' : '1';
    env.BLOOD_ENGINE = engine;
    launch(binary('form-test'));
    break;
  }
  default: fail(usage);
}
