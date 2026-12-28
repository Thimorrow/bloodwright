// Session files let short-lived CLI processes find their browser daemon.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const daemonPath = fileURLToPath(new URL('./daemon.js', import.meta.url));
export const version = process.env.PLAYWRIGHT_CLI_VERSION_FOR_TEST ||
  /version: "([^"]+)"/.exec(readFileSync(join(root, 'package.blood'), 'utf8'))[1];
const windows = process.platform === 'win32';
const hash = text => createHash('sha1').update(text).digest('hex').slice(0, 16);

export function sessionsRoot() {
  if (process.env.PWTEST_DAEMON_SESSION_DIR) return process.env.PWTEST_DAEMON_SESSION_DIR;
  const cache = process.platform === 'darwin' ? join(homedir(), 'Library', 'Caches') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cache, 'playwright-blood', 'daemon');
}
export function findWorkspace(cwd) {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.playwright'))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}
export function sessionFiles(workspace, name) {
  if (/[/\\\0]/.test(name) || name === '.' || name === '..') throw Error('Invalid session name: ' + name);
  const dir = join(sessionsRoot(), hash(workspace ?? root));
  const safe = Buffer.byteLength(name) > 100 ? 's-' + hash(name) : name;
  return {dir, file:join(dir, safe + '.session'), log:join(dir, safe + '.err')};
}

// Managed profiles use an exact session name and a private directory. Never
// infer an erase target from a session file, --profile or userDataDir.
export function managedProfile(workspace, name, create, channel) {
  const {dir} = sessionFiles(workspace, name);
  const parent = process.env.PWTEST_DAEMON_SESSION_DIR ? dir :
    join(tmpdir(), 'pwb-' + (windows ? hash(homedir()) : process.getuid()), 'profiles', hash(dir));
  const safe = Buffer.byteLength(name) > 80 ? hash(name) : name;
  const profile = join(parent, 'ud-' + safe + (channel === 'chrome' ? '-chrome' : '-chrome-for-testing'));
  if (!create && !existsSync(profile)) return;
  if (create) mkdirSync(parent, {recursive:true, mode:0o700});
  const stat = lstatSync(parent);
  if (!stat.isDirectory() || (!windows && (stat.uid !== process.getuid() || (stat.mode & 0o077))) ||
      !realpathSync(parent).startsWith(realpathSync(tmpdir()) + sep))
    throw Error('Unsafe profile directory: ' + parent);
  const marker = join(profile, '.bloodwright-profile');
  if (!existsSync(profile) && create) {
    mkdirSync(profile, {mode:0o700});
    writeFileSync(marker, name, {mode:0o600, flag:'wx'});
  }
  if (!lstatSync(profile).isDirectory() || !existsSync(marker) || !lstatSync(marker).isFile() ||
      readFileSync(marker, 'utf8') !== name)
    throw Error('Not a managed Bloodwright profile: ' + profile);
  return profile;
}

export function eraseProfile(workspace, name, channel) {
  const profile = managedProfile(workspace, name, false, channel);
  if (!profile) return false;
  rmSync(profile, {recursive:true});
  return true;
}
// Unix socket paths are short, so neither the workspace nor the session name is part of it.
export function socketPath(file) {
  // A fresh pipe per launch also prevents reuse by a stale session descriptor.
  if (windows) return '\\\\.\\pipe\\bloodwright-' + randomUUID();
  const shortDir = join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'pwb-' + process.getuid());
  const requested = process.env.PWTEST_SOCKETS_DIR;
  let dir = requested || shortDir;
  let candidate = join(dir, hash(file) + '.sock');
  if (Buffer.byteLength(candidate) >= 103) {
    dir = shortDir;
    candidate = join(dir, hash(file) + '.sock');
  }
  mkdirSync(dir, {recursive:true, mode:0o700});
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (dir !== shortDir && !requested && stat.mode & 0o077))
    throw Error('Unsafe socket directory: ' + dir);
  return candidate;
}

export function read(file) {
  try { return {file, config:JSON.parse(readFileSync(file, 'utf8'))}; }
  catch { return undefined; }
}
export const readSession = (workspace, name) => read(sessionFiles(workspace, name).file);
export function listSessions(workspace, all) {
  const base = sessionsRoot();
  const dirs = all ? (existsSync(base) ? readdirSync(base) : []).map(name => join(base, name)) : [sessionFiles(workspace, 'default').dir];
  return dirs.flatMap(dir => {
    try { return readdirSync(dir).filter(name => name.endsWith('.session')).map(name => read(join(dir, name))).filter(Boolean); }
    catch { return []; }
  });
}
export const forgetSession = entry => rmSync(entry.file, {force:true});

// Where browser.bind() writes its descriptors.
export function registryDirectory() {
  return process.env.PWTEST_SERVER_REGISTRY ||
    join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'bloodwright', 'browsers');
}

function reachable(endpoint) {
  let target;
  if (isAbsolute(endpoint)) target = {path:endpoint};
  else try {
    const url = new URL(endpoint);
    target = {host:url.hostname.replace(/^\[|\]$/g, ''), port:Number(url.port)};
  } catch { return false; }
  return new Promise(done => {
    const socket = connect(target, () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
}

// Live browser servers. Descriptors which no longer answer are removed, and
// only files with a descriptor's shape are touched.
export async function listServers() {
  const dir = registryDirectory();
  if (!existsSync(dir)) return [];
  const servers = [];
  for (const name of readdirSync(dir).sort()) {
    const entry = read(join(dir, name));
    const {browser, endpoint} = entry?.config ?? {};
    if (typeof browser?.guid !== 'string' || typeof endpoint !== 'string') continue;
    if (await reachable(endpoint)) servers.push(entry.config);
    else forgetSession(entry);
  }
  return servers;
}
export const pruneServerRegistry = async () => { await listServers(); };

export async function findServer(title) {
  const server = (await listServers()).find(item => item.title === title);
  if (!server) throw Error(`Error: no browser server named '${title}'. Run playwright-cli list --all.`);
  return server;
}

// Descriptors and profile names are other programs' text. Keep them on one line.
const line = value => String(value).replace(/\x1b\[[0-9;]*m|[\x00-\x1f\x7f-\x9f]/g, '');

export function renderServers(servers, cwd) {
  if (!servers.length) return [];
  const lines = ['### Browser servers available for attach'];
  for (const [workspace, group] of Map.groupBy(servers, server => server.workspaceDir ?? '')) {
    if (workspace) lines.push(line(relative(cwd, resolve(cwd, workspace)) || '/') + ':');
    for (const server of group) {
      const title = line(server.title);
      lines.push(`- browser "${title}":`, '  - browser: ' + line(server.browser.browserName),
        '  - version: v' + line(server.playwrightVersion), '  - data-dir: ' + line(server.browser.userDataDir ?? '<in-memory>'),
        `  - run \`playwright-cli attach "${title}"\` to attach`);
    }
  }
  return lines;
}

const open = entry => new Promise((done, reject) => {
  const socket = connect(entry.config.socketPath, () => done(socket));
  socket.once('error', reject);
});
export async function isAlive(entry) {
  try { (await open(entry)).destroy(); return true; }
  catch { return false; }
}
export async function request(entry, message) {
  const socket = await open(entry);
  return await new Promise((done, reject) => {
    let text = '';
    socket.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('error', reject).on('close', () => {
      if (!text.endsWith('\n')) return reject(Error('Session closed'));
      let response;
      try { response = JSON.parse(text); }
      catch { return reject(Error('Invalid session response')); }
      const {error, ...reply} = response;
      if (error) reject(Error(error)); else done(reply);
    });
    socket.write(JSON.stringify(message) + '\n');
  });
}
export function isCompatible(entry) {
  const parse = text => text.split('.').map(part => parseInt(part, 10) || 0);
  const client = parse(version), daemon = parse(entry.config.version);
  for (let i = 0; i < 3; i++) if (client[i] !== daemon[i]) return client[i] > daemon[i];
  return true;
}

export const connectHint = 'Enable remote debugging at chrome://inspect/#remote-debugging';
export const isEndpointURL = value => /^(https?|wss?):\/\//i.test(value);
export const channelName = value => value.replace(/^remote-debugging:\/\//, '');

const channels = {
  chrome:['google-chrome', 'Google/Chrome'], 'chrome-beta':['google-chrome-beta', 'Google/Chrome Beta'],
  'chrome-dev':['google-chrome-unstable', 'Google/Chrome Dev'], 'chrome-canary':['google-chrome-canary', 'Google/Chrome Canary'],
  chromium:['chromium', 'Chromium'], msedge:['microsoft-edge', 'Microsoft Edge'],
};
export function channelDirectory(channel, {nativeLayout = false} = {}) {
  const [linux, mac] = channels[channel];
  return process.env.CHROME_CONFIG_HOME && !(nativeLayout && process.platform === 'darwin')
    ? join(process.env.CHROME_CONFIG_HOME, linux)
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', mac)
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), linux);
}

const extensionId = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const profileName = /^(Default|Profile \d+)$/;
function hasExtension(profile) {
  return existsSync(join(profile, 'Extensions', extensionId)) || ['Preferences', 'Secure Preferences'].some(file => {
    const record = read(join(profile, file))?.config?.extensions?.settings?.[extensionId];
    return !!record && Object.keys(record).length > 0;
  });
}

// The installed browsers and their profile names, as \`list --all\` shows them.
export function channelListing() {
  if (process.env.PWTEST_CLI_CHANNEL_SCAN_DISABLED_FOR_TEST || !process.env.CHROME_CONFIG_HOME) return '';
  const browsers = [], profiles = [];
  for (const channel of Object.keys(channels)) {
    const dir = channelDirectory(channel);
    let names;
    try { names = readdirSync(dir).filter(name => profileName.test(name)); }
    catch { continue; }
    const scheme = channel.startsWith('msedge') ? 'edge' : 'chrome';
    browsers.push(`- ${channel}:`, '  - data-dir: ' + dir, existsSync(join(dir, 'DevToolsActivePort'))
      ? `  - attach (remote debugging): \`playwright-cli attach --cdp=remote-debugging://${channel}\``
      : `  - attach (remote debugging): enable at ${scheme}://inspect/#remote-debugging`);
    const info = read(join(dir, 'Local State'))?.config?.profile?.info_cache ?? {};
    const rank = name => name === 'Default' ? -1 : Number(name.slice(8));
    for (const name of names.sort((a, b) => rank(a) - rank(b))) {
      const {name:label, user_name:email, gaia_name:account} = info[name] ?? {};
      const shown = email ? `${account || label || email}${account || label ? ` (${email})` : ''}` : label || name;
      profiles.push([`- ${channel} - ${line(shown)}:`, '  - profile-dir: ' + join(dir, name),
        hasExtension(join(dir, name))
          ? `  - attach (extension): \`playwright-cli attach --cdp="extension://${channel}/${name}"\``
          : `  - attach (extension): install at https://chromewebstore.google.com/detail/playwright-extension/${extensionId}`].join('\n'));
    }
  }
  if (!browsers.length) return '';
  return ['### Browsers available to attach', ...browsers,
    ...(profiles.length ? ['', '### Browser profiles available to attach', profiles.join('\n\n')] : [])].join('\n');
}

// Public CLI sessions do not use the test-only extension transport.
export function extensionError(value) {
  const [, channel, profile] = /^extension:\/\/([^/?]+)\/([^/?]+)$/.exec(value) ?? [];
  if (!Object.hasOwn(channels, channel ?? '') || !profileName.test(profile) || hasExtension(join(channelDirectory(channel), profile)))
    return 'Error: attaching through the browser extension is not supported by Playwright in Blood yet; use --cdp';
  return `Error: Playwright Extension not found in "${join(channelDirectory(channel), profile)}"\n\n${channelListing()}`;
}

// Only the browser the caller names is looked up, through the port file that
// Chromium writes while remote debugging is on. No ports are scanned.
export function channelEndpoint(value) {
  const channel = channelName(value);
  if (!Object.hasOwn(channels, channel)) throw Error('Unknown browser channel');
  if (process.env.PWTEST_CLI_CHANNEL_SCAN_DISABLED_FOR_TEST) throw Error('No browser was found');
  const file = join(channelDirectory(channel), 'DevToolsActivePort');
  if (!existsSync(file)) throw Error(`DevToolsActivePort file not found at ${file}\n\n${channelListing()}`);
  const [port, path] = readFileSync(file, 'utf8').split(/\r?\n/);
  if (!/^\d+$/.test(port) || !path?.startsWith('/devtools/')) throw Error('Invalid DevToolsActivePort file at ' + file);
  return `ws://127.0.0.1:${port}${path}`;
}
