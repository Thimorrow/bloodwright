// The config process owns fs.promises, including any hooks installed by the
// fixture. Blood signals each worker's lifetime in its private run directory.
import { promises as fs, readdirSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

export async function artifacts(action, path) {
  if (action === 'start') await fs.mkdir(path, {recursive:true});
  else await fs.rm(path, {recursive:true, force:true});
}

export function observeWorkers(runtime, outputs, firstWorker, operate, timeout) {
  const starts = new Map(), stops = new Map();
  let closed = false;
  function observe(name) {
    const match = /^(worker-(\d+)-(\d+))\.(start|stop)$/.exec(name);
    if (!match) return;
    const [, token, worker, project, action] = match;
    if (Number(worker) < firstWorker || !outputs[project] || stops.has(token)) return;
    const path = join(outputs[project], '.playwright-artifacts-' + worker);
    const signal = suffix => {
      if (!closed) writeFileSync(join(runtime, token + suffix), '');
    };
    if (!starts.has(token)) {
      starts.set(token, operate('start', path).then(() => signal('.ready'), () => signal('.error')));
    }
    if (action === 'stop') {
      // Removal is best effort, with a fresh budget after process exit.
      stops.set(token, (async () => {
        let timer;
        try {
          await Promise.race([starts.get(token).then(() => operate('stop', path)).catch(() => {}),
            new Promise(resolve => timer = setTimeout(resolve, timeout))]);
        } finally { clearTimeout(timer); }
      })());
    }
  }
  const watcher = watch(runtime, (_, name) => observe(name));
  return async () => {
    closed = true;
    watcher.close();
    for (const name of readdirSync(runtime)) observe(name);
    // A group-wide interrupt may prevent native defer blocks from running.
    for (const token of starts.keys()) observe(token + '.stop');
    await Promise.all(stops.values());
  };
}

// A fork inheriting fd 1 would write directly into the native JSON protocol.
// Pipe default inherited output through the same capture as the caller.
export function captureForks() {
  const original = childProcess.fork;
  childProcess.fork = function(file, args, options) {
    if (!Array.isArray(args)) { options = args ?? options; args = []; }
    if (options?.silent || options?.stdio !== undefined) return original(file, args, options);
    const child = original(file, args, {...options, stdio:['inherit','pipe','pipe','ipc']});
    for (const stream of ['stdout','stderr'])
      child[stream].on('data', chunk => process[stream].write(chunk));
    return child;
  };
  syncBuiltinESMExports();
}
