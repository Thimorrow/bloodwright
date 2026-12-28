// The config, plugin factories and cleanup closures share one isolated process.
// Only fixture environment changes and serializable config data cross IPC.
import { fork } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { diagnostics } from './reference-diagnostics.mjs';

// An outstanding timer in a fixture must not hold the config process open.
export async function sendResult(result, done = false) {
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise(resolve => stream.write('', resolve))));
  process.send(result, done ? () => process.exit(0) : undefined);
}

export async function serveSetup(plugins, before) {
  const [{setup, teardown, config, selected, budget, dir, driver, chromium}] = await once(process, 'message');
  process.env.BLOOD_DRIVER = driver;
  if (chromium) process.env.CHROMIUM = chromium;
  config.filteredProjects = config.projects.filter((_, i) => selected[i]);
  const sources = new Map();
  const hooks = diagnostics(sources, realpathSync(dir));
  const cleanups = [];
  const errors = [];
  function track(path) {
    sources.set(realpathSync(path), readFileSync(path, 'utf8'));
  }
  track(config.configFile);
  async function invoke(path) {
    track(path);
    const fn = (await import(pathToFileURL(path))).default;
    if (typeof fn !== 'function') throw Error(path + ': file must export a single function.');
    return fn(config);
  }
  const controller = new AbortController();
  async function start() {
    for (const factory of plugins) {
      controller.signal.throwIfAborted();
      const plugin = typeof factory === 'function' ? factory() : factory;
      cleanups.push(() => plugin.teardown?.());
      await plugin.setup?.(config, dirname(config.configFile));
    }
    for (const path of teardown.reverse()) cleanups.push(() => invoke(path));
    for (const path of setup) {
      controller.signal.throwIfAborted();
      const cleanup = await invoke(path);
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  }
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Error(config.globalTimeout && config.globalTimeout <= 20000 ?
          'Timed out waiting ' + config.globalTimeout / 1000 + 's for the global setup to run' : 'Global hook deadline exceeded'));
      }, budget);
    });
    await Promise.race([start(), timeout]);
  } catch (error) { errors.push(hooks.serialize(error)); }
  finally { clearTimeout(timer); }
  const changes = Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(process.env)])]
    .filter(key => process.env[key] !== before[key]).map(key => [key, process.env[key] ?? null]));
  const stop = once(process, 'message');
  await sendResult({changes, errors});
  await stop;
  const failures = [];
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { failures.push(hooks.serialize(error)); }
  }
  await sendResult({errors:failures, htmlTitle:process.env.PLAYWRIGHT_HTML_TITLE}, true);
}

export function configSession(file, tsconfig, cwd, env) {
  const child = fork(new URL('./reference-inline.mjs', import.meta.url), [file, tsconfig ?? ''], {
    cwd, execArgv:[], silent:true, env:{...env, PATH:dirname(process.execPath), HOME:cwd, TMPDIR:cwd,
      NODE_NO_WARNINGS:'1', PLAYWRIGHT_TEST:'1'},
  });
  let output = '', failure, offset = 0;
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', chunk => { output += chunk; });
  const closed = new Promise(resolve => {
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      if (code !== 0) failure ??= Error(output || 'Global hook exited prematurely');
      resolve();
    });
  });
  async function exchange(data, limit = 20000) {
    const timeout = setTimeout(() => {
      failure = Error('Global hook deadline exceeded');
      child.kill('SIGKILL');
    }, limit);
    try {
      const response = once(child, 'message');
      if (data) child.send(data);
      const result = await Promise.race([response, closed]);
      if (!result) throw failure ?? Error('Missing global hook result');
      return result[0];
    } finally { clearTimeout(timeout); }
  }
  let sequence = 0;
  const pending = new Map();
  child.on('message', ({id, error}) => {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(Error(error));
    else request.resolve();
  });
  closed.then(() => {
    for (const request of pending.values()) request.reject(failure ?? Error('Config process closed'));
    pending.clear();
  });
  return {
    operate(action, path) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, {resolve, reject});
        child.send({id, action, path}, error => {
          if (error) { pending.delete(id); reject(error); }
        });
      });
    },
    async read() {
      const result = await exchange();
      offset = output.length;
      return {...result, stdout:output};
    },
    async begin(input, deadline) {
      const budget = Math.max(1, Math.min(20000, deadline - performance.now()));
      const setup = await exchange({...input, budget}, budget + 1000);
      const end = output.length;
      return {...setup, output:output.slice(offset), async finish() {
        const teardown = await exchange('cleanup');
        await closed;
        if (failure) throw failure;
        return {...teardown, output:output.slice(end)};
      }};
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}
