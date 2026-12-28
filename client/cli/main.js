#!/usr/bin/env node
// Short-lived client. The daemon keeps the browser between commands.
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindArguments, commandHelp, commands, globalHelp, isVariadic, parseArgv, unknownOptions, unsupported, UsageError } from './commands.js';
import { runTraceCommand } from './trace.js';
import { channelListing, channelName, daemonPath, eraseProfile, extensionError, findServer, findWorkspace, forgetSession, isAlive, isCompatible,
  isEndpointURL, listServers, listSessions, read, readSession, renderServers, request, root, sessionFiles, sessionsRoot, version } from './registry.js';

const cwd = process.cwd();
const workspace = findWorkspace(cwd);
let json = process.argv.includes('--json');
const emit = (value, text) => { if (json) console.log(JSON.stringify(value, null, 2)); else if (text !== undefined) console.log(text); };

class Failure extends Error {
  constructor(message, {help, stdout = false} = {}) { super(message); Object.assign(this, {help, stdout}); }
}
const prefix = name => 'playwright-cli' + (name === 'default' ? '' : ` -s=${name}`);
const dashboardFile = () => join(sessionsRoot(), 'dashboard.json');

async function stopSession(entry, closeTabs = false) {
  if (!entry) return false;
  if (!await isAlive(entry)) { forgetSession(entry); return false; }
  await request(entry, {method:'stop', closeTabs}).catch(error => { if (error.message !== 'Session closed') throw error; });
  return true;
}

async function startSession(name, options) {
  await stopSession(readSession(workspace, name));
  const {dir, log} = sessionFiles(workspace, name);
  mkdirSync(dir, {recursive:true, mode:0o700});
  return startDaemon(daemonPath, {name, cwd, workspace, options}, log, 'The browser session did not start');
}

// Resolves once the detached process is ready. Its stderr goes to the log.
async function startDaemon(script, payload, log, failure) {
  const errors = openSync(log, 'w', 0o600);
  // On Windows a detached process locks its working directory. Commands
  // already carry their own cwd, so do not pin the caller's project.
  const child = spawn(process.execPath, [script, JSON.stringify(payload)], {
    detached:true, stdio:['ignore', 'pipe', errors], cwd:process.platform === 'win32' ? root : cwd,
  });
  closeSync(errors);
  const interrupt = () => { child.kill('SIGTERM'); process.exit(130); };
  process.on('SIGINT', interrupt);
  await new Promise((done, reject) => {
    child.stdout.once('data', done);
    child.once('error', reject);
    child.once('close', () => reject(new Failure(readFileSync(log, 'utf8').trim() || failure)));
  });
  process.off('SIGINT', interrupt);
  child.stdout.destroy();
  child.unref();
  return child.pid;
}

async function runCommand(name, message) {
  const entry = readSession(workspace, name);
  if (entry && !isCompatible(entry))
    throw new Failure(`Client is v${version}, session '${name}' is v${entry.config.version}. Run\n\n  ${prefix(name)} open\n\nto restart the browser session.`);
  if (!entry || !await isAlive(entry)) {
    if (entry) forgetSession(entry);
    throw new Failure(`The browser '${name}' is not open, please run open first`, {stdout:true, help:`  ${prefix(name)} open [params]`});
  }
  const {text, isError} = await request(entry, {method:'run', cwd, json, ...message});
  if (isError) process.exitCode = 1;
  return text;
}

async function list(all) {
  const servers = await listServers();
  // Forget dead daemons in every workspace, then list the requested ones.
  const alive = new Set();
  for (const entry of listSessions(workspace, true)) {
    if (await isAlive(entry)) alive.add(entry.file);
    else forgetSession(entry);
  }
  const browsers = [];
  for (const entry of listSessions(workspace, all)) {
    if (!alive.has(entry.file)) continue;
    const {config} = entry;
    browsers.push({name:config.name, workspace:config.workspaceDir ?? dirname(entry.file), status:'open',
      browserType:config.browser.launchOptions.channel ?? config.browser.browserName, userDataDir:config.browser.userDataDir ?? null,
      headed:!config.browser.launchOptions.headless, persistent:!!config.browser.userDataDir, attached:!!config.attached, compatible:isCompatible(entry), version:config.version});
  }
  const lines = browsers.length ? ['### Browsers'] : [];
  for (const [dir, group] of Map.groupBy(browsers, browser => browser.workspace)) {
    if (all) lines.push((relative(cwd, dir) || '/') + ':');
    for (const browser of group) {
      lines.push(`- ${browser.name}:`, '  - status: open');
      if (!browser.compatible) lines.push(`  - version: v${browser.version} [incompatible please re-open]`);
      if (browser.attached) lines.push(`  - browser-type: ${browser.browserType} (attached)`);
      else lines.push(`  - browser-type: ${browser.browserType}`, '  - user-data-dir: ' + (browser.userDataDir ?? '<in-memory>'), `  - headed: ${browser.headed}`);
    }
  }
  const sections = lines.length ? [lines.join('\n')] : [];
  if (all) {
    const serverLines = renderServers(servers, cwd);
    if (serverLines.length) sections.push(Array.isArray(serverLines) ? serverLines.join('\n') : serverLines);
    const channelText = channelListing();
    if (channelText) sections.push(channelText);
  }
  if (!sections.length) sections.push('  (no browsers)');
  emit(all ? {browsers, servers, channelSessions:[]} : {browsers}, sections.join('\n\n'));
}

// Stop only our registered sessions, through their own private control sockets.
// A stale PID may already belong to an unrelated process.
async function killAll() {
  const filter = process.env.PWTEST_KILL_ALL_PID_FILTER_FOR_TEST?.split(',').map(Number);
  const pids = [];
  for (const entry of [...listSessions(workspace, true), read(dashboardFile())].filter(Boolean)) {
    const {pid} = entry.config.pid ? entry.config : await request(entry, {method:'pid'}).catch(() => ({}));
    if (!Number.isSafeInteger(pid) || pid <= 0 || (filter && !filter.includes(pid))) continue;
    if (await stopSession(entry)) pids.push(pid);
  }
  emit({killed:pids.length, pids}, pids.length
    ? [...pids.map(pid => `Killed daemon process ${pid}`), `Killed ${pids.length} daemon process${pids.length === 1 ? '' : 'es'}.`].join('\n')
    : 'No daemon processes found.');
}

async function show(params, session) {
  // Serialize discovery and publication across concurrent CLI processes.
  mkdirSync(sessionsRoot(), {recursive:true, mode:0o700});
  const lock = dashboardFile() + '.lock';
  const deadline = Date.now() + 15000;
  for (;;) {
    try { writeFileSync(lock, String(process.pid), {flag:'wx', mode:0o600}); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() > deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  let wait;
  try { wait = await showLocked(params, session); }
  finally { rmSync(lock, {force:true}); }
  if (typeof wait === "function") return wait();
}

async function showLocked({port = 0, kill, annotate}, session) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Failure(`Error: invalid port ${port}`);
  const file = dashboardFile();
  if (kill) {
    const stopped = await stopSession(read(file));
    return emit({status:stopped ? 'closed' : 'not-open'}, stopped ? 'Dashboard closed.' : 'No dashboard is running.');
  }
  const source = readSession(workspace, session);
  if (annotate && (!source || !await isAlive(source))) throw new Failure('No open session named ' + session);
  const bindTitle = process.env.PWTEST_DASHBOARD_APP_BIND_TITLE ?? source?.config.dashboardTitle;
  let entry = read(file);
  if (entry && entry.config.workspace !== workspace && await isAlive(entry))
    throw new Failure('Dashboard belongs to another workspace. Close it with show --kill first.');
  // Reuse a running dashboard unless another port was asked for.
  if (!entry || !await isAlive(entry) || (port && entry.config.port !== port)) {
    await stopSession(entry);
    mkdirSync(sessionsRoot(), {recursive:true, mode:0o700});
    await startDaemon(fileURLToPath(new URL('./dashboard.js', import.meta.url)), {file, port, workspace, session, bindTitle},
      join(sessionsRoot(), 'dashboard.err'), 'The dashboard did not start');
    entry = read(file);
  }
  const {pid} = await request(entry, {method:'pid'});
  const {url} = entry.config;
  if (annotate) return async () => {
    console.error('Annotate at ' + url + '/annotation.html');
    const {collection} = await request(entry, {method:'annotate', session});
    const {exportAnnotations} = await import('./annotations.js');
    const output = collection ? await exportAnnotations(collection, false) : 'No annotations were submitted';
    return emit({output}, output);
  };
  emit({pid, url}, `### Dashboard opened with pid ${pid}.\nListening on ${url}`);
}

async function attach({name, cdp, endpoint, extension, ...settings}, options) {
  if ([name, cdp, endpoint, extension || undefined].filter(value => value !== undefined).length > 1)
    throw new Failure('Error: only one of [name], --cdp, --endpoint, or --extension can be specified');
  if (extension || cdp?.startsWith('extension:')) {
    if (process.env.BLOOD_UPSTREAM_REFERENCE !== '1' || !process.env.PWTEST_EXTENSION_USER_DATA_DIR)
      throw new Failure(extensionError(cdp));
    cdp ??= 'extension://' + extension;
    if (!/^extension:\/\/chromium(\/(Default|Profile \d+))?$/.test(cdp)) throw new Failure('Invalid extension profile');
    options.session ??= 'chromium';
  }
  let target = cdp ?? endpoint;
  let attachOptions = cdp ? {cdp} : {endpoint};
  let session = options.session ?? process.env.PLAYWRIGHT_CLI_SESSION ?? (endpoint || isEndpointURL(cdp) ? 'default' : channelName(cdp ?? ''));
  if (name !== undefined) {
    const server = await findServer(name);
    if (!server) throw new Failure(`Error: server '${name}' not found. Run 'playwright-cli list --all' to see available servers.`);
    target = name;
    attachOptions = {endpoint:server.endpoint};
    session = options.session ?? process.env.PLAYWRIGHT_CLI_SESSION ?? name;
  } else if (!cdp && !endpoint) {
    throw new Failure('Error: attach requires --cdp=<url-or-channel>, --endpoint=<ws>, or [name]');
  }
  const pid = await startSession(session, {...settings, ...attachOptions});
  const text = await runCommand(session, {command:'snapshot', positional:[], options:{}, raw:options.raw});
  emit(json && {session, pid, result:JSON.parse(text)},
    `### Session \`${session}\` created, attached to \`${target}\`.\nRun commands with: playwright-cli -s=${session} <command>\n\n${text}`);
}

async function detach(session, closeTabs) {
  const entry = readSession(workspace, session);
  if (!entry || !await isAlive(entry)) {
    if (entry) forgetSession(entry);
    return emit({session, status:'not-attached'}, `Browser '${session}' is not attached.`);
  }
  if (!entry.config.attached)
    throw new Failure(`Error: session '${session}' was not attached; use '${prefix(session)} close' to stop it.`);
  await stopSession(entry, closeTabs);
  emit({session, status:'detached'}, `Browser '${session}' detached\n`);
}

function install({skills, global}) {
  if (global && !skills) throw new Failure('Error: --global requires --skills');
  const lines = [];
  if (!global) {
    const config = join(cwd, '.playwright', 'cli.config.json');
    lines.push(`Workspace initialized at \`${cwd}\`.`);
    mkdirSync(dirname(config), {recursive:true});
    if (!existsSync(config)) {
      writeFileSync(config, JSON.stringify({browser:{browserName:'chromium'}}, null, 2) + '\n');
      lines.push('Created default config for chromium.');
    }
    const ignore = join(cwd, '.gitignore');
    if (existsSync(join(cwd, '.git'))) {
      const text = existsSync(ignore) ? readFileSync(ignore, 'utf8') : '';
      if (!text.split(/\r?\n/).some(line => /^\/?\.playwright-cli\/?$/.test(line.trim()))) {
        appendFileSync(ignore, (text && !text.endsWith('\n') ? '\n' : '') + '# Playwright CLI output (may contain credentials)\n.playwright-cli/\n');
        lines.push('Added `.playwright-cli/` to `.gitignore`.');
      }
    }
  }
  if (skills) {
    const targetRoot = skills === 'agents' ? '.agents' : '.claude';
    const relDir = join(targetRoot, 'skills', 'playwright-cli');
    const baseDir = global ? (process.env.HOME || process.env.USERPROFILE || homedir()) : cwd;
    const destDir = join(baseDir, relDir);
    const refsDir = join(destDir, 'references');
    mkdirSync(refsDir, {recursive:true});
    const srcSkill = readFileSync(fileURLToPath(new URL('./SKILL.md', import.meta.url)), 'utf8');
    const allowedLine = 'allowed-tools: Bash(playwright-cli:*) Bash(npx playwright:*) Bash(npx --no-install playwright:*)';
    const content = srcSkill.startsWith('---\n') && !srcSkill.includes('allowed-tools:')
      ? srcSkill.replace(/^---\n/, `---\n${allowedLine}\n`)
      : srcSkill;
    writeFileSync(join(destDir, 'SKILL.md'), content);
    writeFileSync(join(refsDir, 'commands.md'), globalHelp() + '\n');
    lines.push(`Skill installed to \`${global ? destDir : relDir}\`.`);
  }
  emit({installed:true}, lines.join('\n'));
}

function installBrowser({browser, list, 'dry-run': dryRun, shell}) {
  const noShell = shell === false;
  const browsersPath = join(root, 'bench', 'node_modules', 'playwright-core', 'browsers.json');
  const catalog = existsSync(browsersPath) ? JSON.parse(readFileSync(browsersPath, 'utf8')).browsers : [
    {name:'chromium', revision:'1260', browserVersion:'161.0.8219.4'},
    {name:'chromium-headless-shell', revision:'1260', browserVersion:'161.0.8219.4'},
    {name:'firefox', revision:'1589', browserVersion:'162.0.1'},
    {name:'webkit', revision:'2413', browserVersion:'27.2'},
  ];
  if (list) {
    const lines = catalog.filter(b => b.revision).map(b => `${b.name}-${b.revision} (${b.browserVersion || ''})`.trim());
    return emit({browsers:catalog}, lines.join('\n'));
  }
  if (dryRun) {
    const target = browser || 'chromium';
    const selected = catalog.filter(b => b.name === target || (!noShell && b.name === `${target}-headless-shell`));
    const lines = selected.map(b => `${b.name} v${b.revision || b.browserVersion}`);
    return emit({dryRun:true, browsers:selected}, lines.join('\n'));
  }
  throw new Failure('Use ./pw install to download matching browser builds.');
}

async function launchServer(args) {
  const {values:{browser, config}} = parseArgs({args, options:{
    browser:{type:'string'}, config:{type:'string'},
  }});
  if (!['chromium', 'firefox', 'webkit'].includes(browser))
    throw new UsageError('Expected --browser chromium, firefox or webkit');
  const options = config === undefined ? {} : JSON.parse(readFileSync(config, 'utf8'));
  const engines = await import('../index.js');
  const server = await engines[browser].launchServer(options);
  console.log(server.wsEndpoint());
}

async function main() {
  if (process.argv[2] === 'launch-server') return launchServer(process.argv.slice(3));
  if (process.argv[2] === 'trace') return runTraceCommand(process.argv.slice(3), {cwd});
  const {positional, options} = parseArgv(process.argv.slice(2));
  json = options.json === true;
  const [name, ...args] = positional;
  if (options.version) return emit({version}, version);
  const command = commands.get(name);
  if (options.help || !name) {
    const lines = ['playwright-cli - control a local browser from the terminal'];
    if (process.env.CLAUDECODE || process.env.COPILOT_CLI) lines.push('Agent skill: ' + relative(cwd, fileURLToPath(new URL('./SKILL.md', import.meta.url))));
    const help = command ? commandHelp(command) : [...lines, globalHelp()].join('\n\n');
    return emit({help}, help);
  }
  if (unsupported.has(name)) throw new Failure(`'${name}' is not supported by Playwright in Blood yet`);
  if (!command) throw new Failure(`Unknown command: ${name}`, {help:globalHelp()});
  const unknown = unknownOptions(command, options);
  if (unknown.length) throw new Failure(`Unknown option${unknown.length > 1 ? 's' : ''}: ${unknown.map(key => '--' + key).join(', ')}`, {help:commandHelp(command)});
  if (args.length > command.args.length && !isVariadic(command))
    throw new Failure(`error: too many arguments: expected ${command.args.length}, received ${args.length}`, {help:commandHelp(command)});

  const session = options.session ?? process.env.PLAYWRIGHT_CLI_SESSION ?? 'default';
  if (typeof session !== 'string' || !session) throw new UsageError('error: expected one session name');
  const params = bindArguments(command, args, options);
  if (name === 'list') return list(params.all);
  if (name === 'kill-all') return killAll();
  if (name === 'show') return show(params, session);
  if (name === 'attach') return attach(params, options);
  if (name === 'detach') return detach(session, params['close-tabs']);
  if (name === 'install') return install(params);
  if (name === 'install-browser') return installBrowser(params);
  if (name === 'close' && !params.all) {
    const closed = await stopSession(readSession(workspace, session));
    return emit({session, status:closed ? 'closed' : 'not-open'}, closed ? `Browser '${session}' closed\n` : `Browser '${session}' is not open.`);
  }
  if (name === 'close-all' || name === 'close') {
    const closed = [];
    for (const entry of listSessions(workspace)) if (await stopSession(entry)) closed.push(entry.config.name);
    return emit({closed});
  }
  if (name === 'delete-data') {
    const entry = readSession(workspace, session);
    if (entry) { await stopSession(entry); forgetSession(entry); }
    const deleted = eraseProfile(workspace, session, entry?.config?.browser?.launchOptions?.channel ?? process.env.PLAYWRIGHT_MCP_BROWSER);
    return emit({session, deleted}, deleted
      ? "Deleted user data for browser '" + session + "'."
      : "No user data found for browser '" + session + "'.");
  }
  if (name === 'open') {
    const {url = 'about:blank', ...settings} = params;
    const pid = await startSession(session, settings);
    const text = await runCommand(session, {command:'goto', positional:[url], options:{}, raw:options.raw});
    return emit(json && {session, pid, result:JSON.parse(text)}, `### Browser \`${session}\` opened with pid ${pid}.\n${text}`);
  }
  // Global options belong to this process, not to the command.
  const {json:_json, raw, session:_session, ...rest} = options;
  if (name === 'webmcp-call' && rest.params !== undefined) {
    try {
      const parsed = JSON.parse(rest.params);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error();
    } catch {
      throw new UsageError(`error: '--params' option: expected a JSON object`);
    }
  }
  console.log(await runCommand(session, {command:name, positional:args, options:rest, raw:raw || command.raw}));
}

main().catch(error => {
  process.exitCode = 1;
  if (json) return console.log(JSON.stringify({isError:true, error:error.message}, null, 2));
  if (error.stdout) console.log(error.message); else console.error(error.message);
  if (error.help) console.log('\n' + error.help);
});
