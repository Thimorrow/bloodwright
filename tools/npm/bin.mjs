#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { windowsEnvironment } from './windows.mjs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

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
    launch(process.execPath,join(root,'client/merge-reports.mjs'),...args);
    break;
  case 'test':
    launch(process.execPath,join(root,'client/project-cli.mjs'),process.cwd(),...args);
    break;
  case 'cli':
  case 'codegen':
    launch(process.execPath,join(root,command === 'cli' ? 'client/cli/main.js' : 'client/codegen-cli.mjs'),...args);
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
