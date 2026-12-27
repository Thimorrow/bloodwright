// Session files let short-lived CLI processes find their browser daemon.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const daemonPath = fileURLToPath(new URL('./daemon.js', import.meta.url));
export const version = process.env.PLAYWRIGHT_CLI_VERSION_FOR_TEST ||
  /version: "([^"]+)"/.exec(readFileSync(join(root, 'package.blood'), 'utf8'))[1];
const windows = process.platform === 'win32';
const hash = text => createHash('sha1').update(text).digest('hex').slice(0, 16);

function sessionsRoot() {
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
  return {dir, file:join(dir, name + '.session'), log:join(dir, name + '.err')};
}

// Managed profiles use an exact session name and a private directory. Never
// infer an erase target from a session file, --profile or userDataDir.
export function managedProfile(workspace, name, create) {
  const {dir} = sessionFiles(workspace, name);
  const parent = process.env.PWTEST_DAEMON_SESSION_DIR ? dir :
    join(tmpdir(), 'pwb-' + (windows ? hash(homedir()) : process.getuid()), 'profiles', hash(dir));
  const profile = join(parent, 'ud-' + name + '-chrome-for-testing');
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

export function eraseProfile(workspace, name) {
  const profile = managedProfile(workspace, name, false);
  if (!profile) return false;
  rmSync(profile, {recursive:true});
  return true;
}
// Unix socket paths are short, so neither the workspace nor the session name is part of it.
export function socketPath(file) {
  // A fresh pipe per launch also prevents reuse by a stale session descriptor.
  if (windows) return '\\\\.\\pipe\\bloodwright-' + randomUUID();
  const dir = process.env.PWTEST_SOCKETS_DIR || join(process.env.XDG_RUNTIME_DIR || tmpdir(), 'pwb-' + process.getuid());
  mkdirSync(dir, {recursive:true, mode:0o700});
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (!process.env.PWTEST_SOCKETS_DIR && stat.mode & 0o077))
    throw Error('Unsafe socket directory: ' + dir);
  return join(dir, hash(file) + '.sock');
}

function read(file) {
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
