// Config web servers for the inline adapter. A separate host with the clean
// fixture environment owns the process groups. Commands are trusted fixture
// code. The loopback check covers only readiness probes and the address given to
// tests, not what a command itself does. Messages follow Playwright's plugin.
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { get as httpGet } from 'node:http';
import { get as httpsGet } from 'node:https';
import { connect } from 'node:net';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { signalGroup } from '../client/project-server.mjs';

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const stopLimit = 7000;
const outputLimit = 8 << 20;

const debugging = () => /(^|[\s,])(\*|pw:\*|pw:webserver)($|[\s,])/.test(process.env.DEBUG ?? '');
const debug = message => { if (debugging()) process.stderr.write('pw:webserver ' + message + '\n'); };

export function prefixOutput(output, name = 'WebServer') {
  const newline = output.endsWith('\n');
  const lines = output.split('\n');
  if (newline) lines.pop();
  return lines.map(line => '[' + name + '] ' + line).join('\n') + (newline ? '\n' : '');
}

function prepare(server, label) {
  const {port, url, gracefulShutdown:graceful} = server;
  if (port !== undefined && url !== undefined) throw Error("Either 'port' or 'url' should be specified in " + label + '.');
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw Error('Invalid webServer port');
  if (url !== undefined) {
    const {protocol, hostname} = new URL(url);
    if (!['http:', 'https:'].includes(protocol)) throw Error('Invalid webServer URL');
    if (!loopback.has(hostname)) throw Error('Inline webServer.url must use a loopback host');
  }
  if (graceful && !['SIGINT', 'SIGTERM'].includes(graceful.signal)) throw Error('Invalid webServer gracefulShutdown signal');
  const wait = server.wait && Object.fromEntries(Object.entries(server.wait).map(([stream, value]) => {
    if (value?.source === undefined) throw Error('Expected webServer.wait RegExp');
    return [stream, new RegExp(value.source, value.flags)];
  }));
  return {...server, wait,
    gracefulShutdown:graceful && {...graceful, timeout:Math.min(graceful.timeout || 5000, 5000)}};
}

function listening(host, port) {
  return new Promise(done => {
    const socket = connect({host, port});
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
    socket.setTimeout(500, () => socket.destroy(Error('Probe timed out')));
  });
}

function status(url, ignoreHTTPSErrors) {
  return new Promise(done => {
    debug('HTTP GET: ' + url);
    const get = url.protocol === 'https:' ? httpsGet : httpGet;
    const request = get(url, {agent:false, rejectUnauthorized:!ignoreHTTPSErrors, headers:{Accept:'*/*'}}, response => {
      response.destroy();
      debug('HTTP Status: ' + response.statusCode);
      done(response.statusCode);
    });
    request.once('error', error => { debug('Error while checking if ' + url + ' is available: ' + error.message); done(0); });
    request.setTimeout(1000, () => request.destroy(Error('Probe timed out')));
  });
}

async function available({port, url, ignoreHTTPSErrors}) {
  if (port !== undefined)
    return (await Promise.all(['127.0.0.1', '::1'].map(host => listening(host, port)))).some(Boolean);
  const target = new URL(url);
  let code = await status(target, ignoreHTTPSErrors);
  if (code === 404 && target.pathname === '/') code = await status(new URL('/index.html', target), ignoreHTTPSErrors);
  return code >= 200 && code < 404;
}

// Commands usually start a shell. Signal the whole group, then make sure that
// nothing in it survives. A detached grandchild cannot keep the pipes open.
async function stop(child, closed, graceful) {
  if (graceful && signalGroup(child, graceful.signal)) {
    const deadline = performance.now() + graceful.timeout;
    while (signalGroup(child, 0) && performance.now() < deadline) await delay(25);
  }
  signalGroup(child, 'SIGKILL');
  await Promise.race([closed, delay(1000, null, {ref:false})]);
  child.stdout.destroy();
  child.stderr.destroy();
}

async function startServer(options, label, defer, signal) {
  const server = prepare(options, label);
  const {port, url, command, wait, name} = server;
  const probes = port !== undefined || url !== undefined;
  if (probes && await available(server)) {
    if (server.reuseExistingServer) return;
    throw Error((url ?? 'http://localhost:' + port) + ' is already used, make sure that nothing is running on the ' +
      'port/url or set reuseExistingServer:true in ' + label + '.');
  }
  if (!command?.trim()) throw Error(label + '.command cannot be empty');
  signal.throwIfAborted();
  // A null value in the serialized config stands for an unset variable.
  const env = {BROWSER:'none', FORCE_COLOR:'1', DEBUG_COLORS:'1', ...process.env, ...server.env};
  for (const [key, value] of Object.entries(env)) if (value === null || value === undefined) delete env[key];
  const child = spawn(command, {cwd:server.cwd, env, shell:true, detached:true, stdio:['ignore', 'pipe', 'pipe']});
  const closed = new Promise(done => child.once('close', done));
  const kill = () => signalGroup(child, 'SIGKILL');
  process.once('exit', kill);
  defer(async () => {
    await stop(child, closed, server.gracefulShutdown);
    process.removeListener('exit', kill);
  });
  let failure, ready = false;
  child.once('error', error => { failure ??= error; });
  child.once('exit', code => {
    failure ??= Error(code ? 'Process from ' + label + ' was not able to start. Exit code: ' + code :
      'Process from ' + label + ' exited early.');
  });
  for (const stream of ['stdout', 'stderr']) {
    const pattern = wait?.[stream];
    const piped = debugging() || (server[stream] ?? (stream === 'stderr' ? 'pipe' : 'ignore')) === 'pipe';
    let buffer = '';
    child[stream].setEncoding('utf8').on('data', data => {
      if (piped) process[stream].write(prefixOutput(data, name));
      if (!pattern || ready) return;
      buffer = (buffer + stripVTControlCharacters(data)).slice(-65536);
      pattern.lastIndex = 0;
      const match = pattern.exec(buffer);
      if (!match) return;
      for (const [key, value] of Object.entries(match.groups ?? {}))
        if (value !== undefined) process.env[key.toUpperCase()] = value;
      ready = true;
    });
  }
  debug('Process started');
  if (!probes && !wait?.stdout && !wait?.stderr) return;
  const timeout = server.timeout || 60000;
  const deadline = performance.now() + timeout;
  const pauses = [100, 250, 500];
  while (!ready) {
    signal.throwIfAborted();
    if (failure) throw failure;
    if (probes && await available(server)) break;
    const next = performance.now() + (pauses.shift() ?? 1000);
    // Poll in short slices so that output, exit and the deadline are noticed.
    while (!ready && !failure && performance.now() < Math.min(next, deadline))
      await delay(Math.max(1, Math.min(25, deadline - performance.now())), null, {signal});
    if (!ready && performance.now() >= deadline) throw Error('Timed out waiting ' + timeout + 'ms from ' + label + '.');
  }
  debug('WebServer available');
}

// The `webServer()` plugin that configs import from 'playwright/lib/runner'.
export function webServer(options) {
  const cleanups = [];
  return {
    name:'playwright:webserver',
    async setup(config, configDir) {
      const signal = AbortSignal.timeout(20000);
      await startServer({...options, cwd:resolve(configDir, options.cwd ?? '.')}, 'config.webServer',
        cleanup => cleanups.push(cleanup), signal);
    },
    async teardown() {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    },
  };
}

const flush = () => Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));

if (import.meta.main) {
  const cleanups = [];
  const abort = new AbortController();
  let stopping;
  const stopAll = () => stopping ??= (async () => {
    abort.abort(Error('webServer startup interrupted'));
    const errors = [];
    const all = (async () => {
      for (const cleanup of cleanups.reverse())
        try { await cleanup(); } catch (error) { errors.push({message:'Error: ' + error.message}); }
    })();
    await Promise.race([all, delay(stopLimit, null, {ref:false})]);
    return errors;
  })();
  for (const event of ['disconnect', 'SIGINT', 'SIGTERM'])
    process.once(event, () => stopAll().finally(() => process.exit(1)));

  const [{servers, label, budget}] = await once(process, 'message');
  const before = {...process.env};
  const errors = [];
  const timer = setTimeout(() => abort.abort(Error('Timed out waiting ' + budget + 'ms for webServer')), budget);
  try {
    // As in Playwright, a single top-level port provides the base URL.
    const port = label === 'config.webServer' && !Array.isArray(servers) && !servers.url && servers.port;
    if (port) process.env.PLAYWRIGHT_TEST_BASE_URL = 'http://localhost:' + port;
    for (const server of [servers].flat())
      await startServer(server, label, cleanup => cleanups.push(cleanup), abort.signal);
  } catch (error) { errors.push({message:'Error: ' + (abort.signal.reason?.message ?? error.message)}); }
  clearTimeout(timer);
  const changes = Object.fromEntries(Object.keys(process.env)
    .filter(key => process.env[key] !== before[key]).map(key => [key, process.env[key]]));
  const finish = once(process, 'message');
  process.send({changes, errors});
  await finish;
  const failures = await stopAll();
  await flush();
  process.send({errors:failures}, () => process.exit(0));
}

export async function beginWebServers(cwd, env, servers, deadline, {label = 'config.webServer', signal, onOutput} = {}) {
  const child = fork(import.meta.filename, [], {
    cwd, execArgv:[], silent:true,
    env:{PLAYWRIGHT_TEST:'1', ...env, PATH:dirname(process.execPath), HOME:cwd, TMPDIR:cwd, NODE_NO_WARNINGS:'1'},
  });
  const captured = {output:'', stdout:'', stderr:''};
  for (const name of ['stdout', 'stderr'])
    child[name].setEncoding('utf8').on('data', chunk => {
      for (const key of ['output', name]) captured[key] = (captured[key] + chunk).slice(-outputLimit);
      onOutput?.(name, chunk);
    });
  const closed = new Promise(done => child.once('close', done));
  let failure, interrupted = false;
  child.once('error', error => { failure = error; });
  const interrupt = () => { interrupted = true; child.kill('SIGTERM'); };
  if (signal?.aborted) {
    interrupted = true;
    child.kill('SIGTERM');
    await closed;
    return {changes:{}, errors:[], async finish() { return {errors:[], ...captured}; }};
  }
  signal?.addEventListener('abort', interrupt, {once:true});
  closed.then(() => signal?.removeEventListener('abort', interrupt));
  async function exchange(data, limit) {
    // SIGTERM lets the host reap its process groups before the final kill.
    let kill;
    const timer = setTimeout(() => {
      failure = Error('webServer host deadline exceeded');
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), stopLimit + 1000);
    }, limit);
    try {
      const response = once(child, 'message');
      child.send(data);
      const result = await Promise.race([response, closed.then(() => undefined)]);
      if (!result) {
        if (interrupted || signal?.aborted) return {changes:{}, errors:[]};
        throw failure ?? Error(captured.output || 'webServer host exited prematurely');
      }
      return result[0];
    } finally { clearTimeout(timer); clearTimeout(kill); }
  }
  const budget = Math.max(1, Math.round(Math.min(20000, deadline - performance.now())));
  const started = await exchange({servers, label, budget}, budget + stopLimit);
  return {...started, async finish() {
    if (interrupted || child.exitCode !== null || child.signalCode !== null) {
      await closed;
      return {errors:[], ...captured};
    }
    const stopped = await exchange('cleanup', stopLimit + 1000);
    await closed;
    return {...stopped, ...captured};
  }};
}
