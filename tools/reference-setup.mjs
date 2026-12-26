// Keep the returned cleanup function in the same isolated process as the
// setup. Only the fixture's own environment changes are sent to its workers.
import { registerHooks } from 'node:module';
import { fork } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { diagnostics } from './reference-diagnostics.mjs';

if (import.meta.main) {
  const [{setup, teardown, config}] = await once(process, 'message');
  const before = {...process.env};
  const sources = new Map();
  registerHooks({
    load(url, context, next) {
      // Give Node the module kind up front for ESM TypeScript setup files.
      if (url.startsWith('file:') && url.endsWith('.ts')) {
        const source = readFileSync(new URL(url), 'utf8');
        if (/^\s*(?:export|import)\s/m.test(source))
          return {source, format:'module-typescript', shortCircuit:true};
      }
      return next(url, context);
    },
  });
  const hooks = diagnostics(sources, process.cwd());
  const cleanups = [];
  const errors = [];
  async function invoke(path) {
    sources.set(path, readFileSync(path, 'utf8'));
    const fn = (await import(pathToFileURL(path))).default;
    if (typeof fn !== 'function') throw Error('Expected global hook function in ' + path);
    return fn(config);
  }
  for (const path of teardown) cleanups.push(() => invoke(path));
  try {
    for (const path of setup) {
      const cleanup = await invoke(path);
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  } catch (error) { errors.push(hooks.serialize(error)); }
  const changes = Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(process.env)])]
    .filter(key => process.env[key] !== before[key]).map(key => [key, process.env[key] ?? null]));
  const stop = once(process, 'message');
  process.send({changes, errors});
  await stop;
  const failures = [];
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { failures.push(hooks.serialize(error)); }
  }
  process.send({errors:failures}, () => process.disconnect());
}

export async function beginSetup(cwd, env, input, deadline) {
  const child = fork(import.meta.filename, [], {
    cwd, execArgv:[], silent:true, env:{...env, PATH:dirname(process.execPath), HOME:cwd, TMPDIR:cwd},
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', chunk => { output += chunk; });
  let failure;
  const closed = new Promise(resolve => {
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      if (code !== 0) failure ??= Error(output || 'Global hook exited prematurely');
      resolve();
    });
  });
  async function exchange(data) {
    const timeout = setTimeout(() => {
      failure = Error('Global hook deadline exceeded');
      child.kill('SIGKILL');
    }, Math.max(1, Math.min(20000, deadline - performance.now())));
    try {
      const response = once(child, 'message');
      child.send(data);
      const result = await Promise.race([response, closed]);
      if (!result) throw failure ?? Error('Missing global hook result');
      return result[0];
    } finally { clearTimeout(timeout); }
  }
  try {
    const setup = await exchange(input);
    const setupOutput = output;
    return {...setup, output:setupOutput, async finish() {
      const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
      try {
        const teardown = await exchange('cleanup');
        await closed;
        if (failure) throw failure;
        return {...teardown, output:output.slice(setupOutput.length)};
      } finally { clearTimeout(timer); }
    }};
  } catch (error) {
    child.kill('SIGKILL');
    await closed;
    throw error;
  }
}
