// Private test harness for the CLI debugger. Only the native runner loads specs.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { request, root, sessionFiles, version } from '../client/cli/registry.js';

const [command, arg, value] = process.argv.slice(2);
const workspace = dirname(process.env.PWTEST_SERVER_REGISTRY);
const socketPath = join(workspace, 'debug.sock');
const readyFile = join(workspace, 'paused');
const name = process.env.BLOOD_DEBUG_NAME;

if (name && process.argv[1]?.endsWith('/client/spec-host.mjs')) {
  if (process.argv[3] !== 'list') await install();
} else if (command === 'test') {
  const name = 'debug-' + randomUUID();
  const cwd = process.cwd();
  const specs = readdirSync(cwd, {withFileTypes:true}).filter(e => e.isFile() && /\.(test|spec)\.ts$/.test(e.name))
      .map(e => join(cwd, e.name));
  if (!specs.length) throw Error('No local test files');
  const watcher = watch(workspace, (_, file) => {
    if (file === 'paused') console.log('playwright-cli attach ' + name);
  });
  const env = {...process.env, BLOOD_DEBUG_NAME:name, BLOOD_DEBUG_CWD:cwd,
    NODE_OPTIONS:'--import=' + import.meta.url, BLOOD_DRIVER:join(root, 'form-test')};
  delete env.BLOOD_UPSTREAM_REFERENCE;
  delete env.BLOOD_UPSTREAM_URL;
  const child = spawn(join(root, 'runner/runner'), ['--workers','1','--reuse-browser','--timeout','40000',
    '--browser','chromium','--last-failed-file',join(workspace,'last.json'), ...specs], {cwd:root, env, stdio:'inherit'});
  child.on('exit', status => { watcher.close(); process.exitCode = status ?? 1; });
} else {
  const session = command === 'attach' ? arg : command.slice('--session='.length);
  const {text} = await request({config:{socketPath}}, {session, action:command === 'attach' ? command : arg, value});
  console.log(text);
}

async function install() {
  const {chromium} = await import('../client/index.js');
  const {formatLocator} = await import('../client/recorder/locators.js');
  const {parseStackLocation} = await import('../client/debugger.js');
  const {dir, file} = sessionFiles(workspace, name);
  const launch = chromium.launch;
  let active, attached = false, bound;
  const paused = () => {
    const details = active?.debugger.pausedDetails();
    if (!details) throw Error('Debugger is not paused');
    const loc = details.location;
    return '### Paused\n- ' + details.title + (loc ? ' at ' + relative(workspace, loc.file) + ':' + loc.line : '');
  };
  async function handle({session, action, value}) {
    if (!active || session !== name) throw Error('No paused session');
    const context = active;
    const dbg = context.debugger;
    if (action === 'attach') {
      const text = paused();
      mkdirSync(dir, {recursive:true, mode:0o700});
      writeFileSync(file, JSON.stringify({name, version, workspaceDir:workspace, socketPath, attached:true,
        browser:{browserName:'chromium',launchOptions:{headless:true}}}), {mode:0o600});
      attached = true;
      return text;
    }
    if (!attached) throw Error('Attach to the debugger first');
    if (action === 'snapshot') {
      const page = context.pages().at(-1);
      return ['### Snapshot','```yaml',await page.ariaSnapshot({mode:'ai'}),'```'].join('\n');
    }
    if (action === 'resume') {
      attached = false;
      active = undefined;
      rmSync(file, {force:true});
      await dbg.resume();
      return 'Resumed';
    }
    const match = action === 'pause-at' && /^([^/]+):(\d+)$/.exec(value);
    if (!match && action !== 'step-over') throw Error('Unsupported debug command');
    const next = new Promise(resolve => {
      const changed = () => {
        if (!dbg.isPaused() && !context.isClosed()) return;
        dbg.off('pausedstatechanged', changed);
        context.off('close', changed);
        resolve();
      };
      dbg.on('pausedstatechanged', changed);
      context.on('close', changed);
    });
    if (match) await dbg.runTo({file:match[1], line:Number(match[2])});
    else await dbg.next();
    await next;
    return paused();
  }
  const server = createServer(socket => {
    socket.on('error', () => {});
    const lines = createInterface({input:socket});
    lines.once('line', async line => {
      let response;
      try { response = {text:await handle(JSON.parse(line))}; }
      catch (error) { response = {error:error.message}; }
      socket.end(JSON.stringify(response) + '\n');
    });
  });
  rmSync(socketPath, {force:true});
  server.listen(socketPath).unref();
  chromium.launch = async (...args) => {
    const browser = await launch.apply(chromium, args);
    const create = browser.newContext.bind(browser);
    browser.newContext = async (...options) => {
      const context = await create(...options);
      const dbg = context.debugger;
      context.on('page', page => {
        const original = page._assert.bind(page);
        page._assert = (spec, selector = ':root') => {
          const matcher = spec.expression.replace(/\.([a-z])/g, (_, c) => c.toUpperCase());
          const title = 'Expect "' + (spec.isNot ? 'not ' : '') + matcher + '" ' + formatLocator('javascript', selector);
          const location = parseStackLocation(new Error().stack, file => !file.startsWith(workspace + '/'));
          return dbg._runCall({method:'expect', title, location}, () => original(spec, selector));
        };
        void dbg.requestPause();
      });
      dbg.on('pausedstatechanged', async () => {
        if (!dbg.isPaused()) return;
        active = context;
        bound ??= browser.bind(name, {workspaceDir:process.env.BLOOD_DEBUG_CWD});
        await bound;
        writeFileSync(readyFile, name);
      });
      return context;
    };
    return browser;
  };
}
