// Config web servers for the inline adapter. A separate host with the clean
// fixture environment reuses the public lifecycle and owns the process groups.
// Commands are trusted fixture code. The loopback check covers only readiness
// probes and the address given to tests, not what a command itself does.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startServer } from '../client/project-server.mjs';

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const stopLimit = 7000;
const outputLimit = 8 << 20;

function prepare(server) {
  if (server.url !== undefined && !loopback.has(new URL(server.url).hostname))
    throw Error('Inline webServer.url must use a loopback host');
  const wait = server.wait && Object.fromEntries(Object.entries(server.wait)
    .map(([stream, value]) => [stream, value?.source === undefined ? value : new RegExp(value.source, value.flags)]));
  const graceful = server.gracefulShutdown;
  return {...server, wait,
    gracefulShutdown: graceful && {...graceful, timeout:Math.min(graceful.timeout || 5000, 5000)}};
}

if (import.meta.main) {
  const cleanups = [];
  const abort = new AbortController();
  let stopping;
  const stop = () => stopping ??= (async () => {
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
    process.once(event, () => stop().finally(() => process.exit(1)));

  const [{servers, budget}] = await once(process, 'message');
  const before = {...process.env};
  const errors = [];
  const timer = setTimeout(() => abort.abort(Error('Timed out waiting ' + budget + 'ms for webServer')), budget);
  try {
    // As in Playwright, the first configured port provides the base URL.
    const port = !Array.isArray(servers) && servers.port;
    if (port) process.env.PLAYWRIGHT_TEST_BASE_URL = 'http://localhost:' + port;
    const prepared = [servers].flat().map(prepare);
    for (const server of prepared)
      await startServer(server, server.dir, {defer:cleanup => cleanups.push(cleanup)}, abort.signal);
  } catch (error) { errors.push({message:'Error: ' + error.message}); }
  clearTimeout(timer);
  const changes = Object.fromEntries(Object.keys(process.env)
    .filter(key => process.env[key] !== before[key]).map(key => [key, process.env[key]]));
  const finish = once(process, 'message');
  process.send({changes, errors});
  await finish;
  process.send({errors:await stop()}, () => process.exit(0));
}

export async function beginWebServers(cwd, env, servers, deadline) {
  const child = fork(import.meta.filename, [], {
    cwd, execArgv:[], silent:true,
    env:{...env, PATH:dirname(process.execPath), HOME:cwd, TMPDIR:cwd, NODE_NO_WARNINGS:'1'},
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-outputLimit); });
  const closed = new Promise(resolve => child.once('close', resolve));
  let failure;
  child.once('error', error => { failure = error; });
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
      if (!result) throw failure ?? Error(output || 'webServer host exited prematurely');
      return result[0];
    } finally { clearTimeout(timer); clearTimeout(kill); }
  }
  const budget = Math.max(1, Math.round(Math.min(20000, deadline - performance.now())));
  const started = await exchange({servers, budget}, budget + stopLimit);
  return {...started, async finish() {
    const stopped = await exchange('cleanup', stopLimit + 1000);
    await closed;
    return {...stopped, output};
  }};
}
