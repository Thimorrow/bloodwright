#!/usr/bin/env node
// Short-lived client. The daemon keeps the browser between commands.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindArguments, commandHelp, commands, globalHelp, isVariadic, parseArgv, unknownOptions, unsupported, UsageError } from './commands.js';
import { daemonPath, eraseProfile, findWorkspace, forgetSession, isAlive, isCompatible, listSessions, readSession, request, root, sessionFiles, version } from './registry.js';

const cwd = process.cwd();
const workspace = findWorkspace(cwd);
let json = process.argv.includes('--json');
const emit = (value, text) => { if (json) console.log(JSON.stringify(value, null, 2)); else if (text !== undefined) console.log(text); };

class Failure extends Error {
  constructor(message, {help, stdout = false} = {}) { super(message); Object.assign(this, {help, stdout}); }
}
const prefix = name => 'playwright-cli' + (name === 'default' ? '' : ` -s=${name}`);

async function stopSession(entry) {
  if (!entry) return false;
  if (!await isAlive(entry)) { forgetSession(entry); return false; }
  await request(entry, {method:'stop'}).catch(error => { if (error.message !== 'Session closed') throw error; });
  return true;
}

async function startSession(name, options) {
  await stopSession(readSession(workspace, name));
  const {dir, log} = sessionFiles(workspace, name);
  mkdirSync(dir, {recursive:true, mode:0o700});
  const errors = openSync(log, 'w', 0o600);
  const child = spawn(process.execPath, [daemonPath, JSON.stringify({name, cwd, workspace, options})],
    {detached:true, stdio:['ignore', 'pipe', errors], cwd});
  closeSync(errors);
  const interrupt = () => { child.kill('SIGTERM'); process.exit(130); };
  process.on('SIGINT', interrupt);
  await new Promise((done, reject) => {
    child.stdout.once('data', done);
    child.once('error', reject);
    child.once('close', () => reject(new Failure(readFileSync(log, 'utf8').trim() || 'The browser session did not start')));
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
  const browsers = [];
  for (const entry of listSessions(workspace, all)) {
    if (!await isAlive(entry)) { forgetSession(entry); continue; }
    const {config} = entry;
    browsers.push({name:config.name, workspace:config.workspaceDir ?? dirname(entry.file), status:'open',
      browserType:config.browser.launchOptions.channel ?? config.browser.browserName, userDataDir:config.browser.userDataDir ?? null,
      headed:!config.browser.launchOptions.headless, persistent:!!config.browser.userDataDir, attached:false, compatible:isCompatible(entry), version:config.version});
  }
  const lines = browsers.length ? ['### Browsers'] : ['  (no browsers)'];
  for (const [dir, group] of Map.groupBy(browsers, browser => browser.workspace)) {
    if (all) lines.push((relative(cwd, dir) || '/') + ':');
    for (const browser of group) {
      lines.push(`- ${browser.name}:`, '  - status: open');
      if (!browser.compatible) lines.push(`  - version: v${browser.version} [incompatible please re-open]`);
      lines.push(`  - browser-type: ${browser.browserType}`, '  - user-data-dir: ' + (browser.userDataDir ?? '<in-memory>'), `  - headed: ${browser.headed}`);
    }
  }
  emit(all ? {browsers, servers:[], channelSessions:[]} : {browsers}, lines.join('\n'));
}

// Stop only our registered sessions, through their own private control sockets.
// A stale PID may already belong to an unrelated process.
async function killAll() {
  const filter = process.env.PWTEST_KILL_ALL_PID_FILTER_FOR_TEST?.split(',').map(Number);
  const pids = [];
  for (const entry of listSessions(workspace, true)) {
    const {pid} = entry.config.pid ? entry.config : await request(entry, {method:'pid'}).catch(() => ({}));
    if (!Number.isSafeInteger(pid) || pid <= 0 || (filter && !filter.includes(pid))) continue;
    if (await stopSession(entry)) pids.push(pid);
  }
  emit({killed:pids.length, pids}, pids.length
    ? [...pids.map(pid => `Killed daemon process ${pid}`), `Killed ${pids.length} daemon process${pids.length === 1 ? '' : 'es'}.`].join('\n')
    : 'No daemon processes found.');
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

async function main() {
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
  if (name === 'install') return install(params);
  if (name === 'install-browser') return installBrowser(params);
  if (name === 'close') {
    const closed = await stopSession(readSession(workspace, session));
    return emit({session, status:closed ? 'closed' : 'not-open'}, closed ? `Browser '${session}' closed\n` : `Browser '${session}' is not open.`);
  }
  if (name === 'close-all') {
    const closed = [];
    for (const entry of listSessions(workspace)) if (await stopSession(entry)) closed.push(entry.config.name);
    return emit({closed});
  }
  if (name === 'delete-data') {
    const entry = readSession(workspace, session);
    if (entry) { await stopSession(entry); forgetSession(entry); }
    const deleted = eraseProfile(workspace, session);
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
