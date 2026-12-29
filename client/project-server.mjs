// Web servers belong to the config process, not to an individual test worker.
import { spawn, spawnSync } from 'node:child_process';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { connect } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';

// DEBUG=pw:webserver explains what the start waits for, and shows the complete output.
const debugging = (process.env.DEBUG ?? '').split(/[\s,]+/).some(name => ['*','pw:*','pw:webserver'].includes(name));
const debug = text => { if (debugging) console.error('pw:webserver ' + text); };

function listening(host, port, signal) {
  return new Promise(done => {
    const socket = connect({host, port, signal});
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => socket.destroy(Error('Probe timed out')));
  });
}

function probe(url, ignoreHTTPSErrors, signal) {
  return new Promise(done => {
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    debug('HTTP GET: ' + url);
    const request = get(url, { signal, agent:false, headers:{accept:'*/*'}, rejectUnauthorized:!ignoreHTTPSErrors }, response => {
      response.destroy();
      debug('HTTP Status: ' + response.statusCode);
      done(response.statusCode);
    });
    request.once('error', error => { debug('Error while checking if ' + url + ' is available: ' + error.message); done(0); });
    request.setTimeout(1000, () => request.destroy());
  });
}

async function available(server, signal) {
  if (server.port !== undefined)
    return (await Promise.all(['127.0.0.1','::1'].map(host => listening(host, server.port, signal)))).some(Boolean);
  if (!server.url) return false;
  const url = new URL(server.url);
  let code = await probe(url, server.ignoreHTTPSErrors, signal);
  if (code === 404 && url.pathname === '/')
    code = await probe(new URL('/index.html', url), server.ignoreHTTPSErrors, signal);
  return code >= 200 && code < 404;
}

// The command usually starts a shell and a package manager. Killing only the
// shell would leave the actual listener alive for the next invocation.
export function signalGroup(child, signal) {
  if (!child.pid) return false;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return false;
    if (signal === 0) return child.kill(0);
    // Windows has no POSIX process groups. Target only the shell we spawned
    // and its descendants, including npm and the actual server process.
    const taskkill = resolve(process.env.SystemRoot, 'System32', 'taskkill.exe');
    const result = spawnSync(taskkill, ['/PID', String(child.pid), '/T', '/F'],
      {windowsHide:true, timeout:5000, stdio:'ignore'});
    if (result.error) throw result.error;
    if (result.status === 0) return true;
    if (!child.kill(0)) return false;
    throw Error('Unable to stop Windows process tree ' + child.pid + ' (taskkill ' + result.status + ')');
  }
  try { process.kill(-child.pid, signal); return true; }
  catch (error) {
    if (error.code === 'ESRCH' || error.code === 'EPERM' && exited(child.pid)) return false;
    throw error;
  }
}

// macOS reports EPERM, not ESRCH, for a group whose members all await reaping (Z)
// or are still exiting (E).
// A live process owned by another user must still surface as an error.
function exited(...groups) {
  const { status, stdout } = spawnSync('/bin/ps', ['-axo','pgid=,stat='], {encoding:'utf8',timeout:2000});
  return status === 0 && stdout.trim().split('\n').map(row => row.trim().split(/\s+/))
    .every(([id, state]) => !groups.includes(Number(id)) || /^Z|E/.test(state));
}

// Blood puts worker processes in separate POSIX process groups. Freeze the
// scheduler before enumerating its direct children, so no replacement worker
// can start during cancellation. Never take a PID from a project or report.
// The hosts then run their hooks and fixture teardowns until force aborts. Without it they stop at once.
export async function interruptRunner(child, force = AbortSignal.abort()) {
  if (process.platform === 'win32') {
    signalGroup(child, 'SIGKILL');
    return;
  }
  if (!child.pid || !child.kill('SIGSTOP')) return;
  const groups = [];
  try {
    const table = spawnSync('/bin/ps', ['-axo','pid=,ppid=,pgid='], {encoding:'utf8',timeout:2000});
    if (table.status !== 0) {
      console.error('Unable to verify worker groups during shutdown');
      return;
    }
    for (const row of table.stdout.trim().split('\n')) {
      const [pid,parent,group] = row.trim().split(/\s+/).map(Number);
      if (parent !== child.pid || group !== pid) continue;
      groups.push(pid);
      try { process.kill(pid, 'SIGINT'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    const deadline = performance.now() + 30000;
    while (!force.aborted && performance.now() < deadline && !exited(...groups)) await delay(50);
  } finally {
    for (const pid of groups) signalGroup({pid}, 'SIGKILL');
    signalGroup(child, 'SIGKILL');
  }
}

async function stop(child, closed, graceful) {
  if (process.platform === 'win32') {
    // gracefulShutdown signals are POSIX-only. Bound the pipe drain too.
    let timer;
    try {
      signalGroup(child, 'SIGKILL');
      await Promise.race([closed, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Timed out closing webServer pipes')), 5000);
      })]);
    } catch (error) {
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      throw error;
    } finally { clearTimeout(timer); }
    return;
  }
  if (graceful && signalGroup(child, graceful.signal)) {
    const deadline = performance.now() + (graceful.timeout || 5000);
    while (signalGroup(child, 0) && performance.now() < deadline) await delay(25);
  }
  signalGroup(child, 'SIGKILL');
  await closed;
}

export async function startServer(server, dir, resources, signal, print, label = 'config.webServer') {
  const { port, url, command, wait, gracefulShutdown, name = 'WebServer' } = server;
  if (port !== undefined && url !== undefined) throw Error("Either 'port' or 'url' should be specified in " + label + '.');
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    throw Error('Invalid webServer port');
  if (url !== undefined && !['http:', 'https:'].includes(new URL(url).protocol)) throw Error('Invalid webServer URL');
  if (gracefulShutdown && !['SIGINT','SIGTERM'].includes(gracefulShutdown.signal))
    throw Error('Invalid webServer gracefulShutdown signal');
  for (const stream of ['stdout', 'stderr'])
    if (wait?.[stream] !== undefined && !(wait[stream] instanceof RegExp)) throw Error('Expected webServer.wait RegExp');
  const timeout = server.timeout || 60000;
  const deadline = performance.now() + timeout;
  const controller = new AbortController();
  const startup = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(Error('Timed out waiting ' + timeout + 'ms from ' + label + '.')), timeout);
  try {
    const reused = await available(server, startup);
    startup.throwIfAborted();
    if (reused) {
      if (server.reuseExistingServer) return;
      throw Error((url ?? 'http://localhost:' + port) + ' is already used, make sure that nothing is running on the port/url or set reuseExistingServer:true in ' + label + '.');
    }
    if (!command?.trim()) throw Error(label + '.command cannot be empty');
    debug('Starting WebServer process ' + command + '...');
    const child = spawn(command, {
      cwd: resolve(dir, server.cwd ?? '.'), shell:true, detached:process.platform !== 'win32', windowsHide:true, stdio:['ignore','pipe','pipe'],
      env:{ BROWSER:'none', FORCE_COLOR:'1', DEBUG_COLORS:'1', ...process.env, ...server.env },
    });
    const closed = new Promise(done => child.once('close', done));
    resources.defer(() => stop(child, closed, gracefulShutdown));
    child.once('error', error => controller.abort(error));
    child.once('exit', code => controller.abort(Error('Process from ' + label + (code ? ' was not able to start. Exit code: ' + code : ' exited early.'))));
    let ready = false;
    for (const stream of ['stdout','stderr']) {
      const pattern = wait?.[stream];
      const pipe = debugging || (server[stream] ?? (stream === 'stderr' ? 'pipe' : 'ignore')) === 'pipe';
      let buffer = '';
      child[stream].setEncoding('utf8').on('data', data => {
        if (pipe) print(stream, data.replace(/^(?!$)/gm, '[' + name + '] '));
        if (!pattern || startup.aborted || ready) return;
        buffer = (buffer + stripVTControlCharacters(data)).slice(-65536);
        pattern.lastIndex = 0;
        const match = pattern.exec(buffer);
        if (!match) return;
        for (const [key, value] of Object.entries(match.groups ?? {}))
          if (value !== undefined) process.env[key.toUpperCase()] = value;
        ready = true;
      });
    }
    await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
    debug('Process started');
    if (!port && !url && !wait?.stdout && !wait?.stderr) return;
    while (!ready) {
      startup.throwIfAborted();
      if (await available(server, startup)) break;
      if (!ready) await delay(Math.min(100, Math.max(1, deadline - performance.now())), null, {signal:startup});
    }
    startup.throwIfAborted();
    debug('WebServer available');
  } catch (error) {
    throw startup.reason ?? error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
