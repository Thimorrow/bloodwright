import { spawn } from 'node:child_process';

const occurrences = (text, part) => part ? text.split(part).length - 1 : 0;

export function interactive(run) {
  let output = '', ended = false;
  const pending = new Set();
  const controller = new AbortController();
  function wake() {
    for (const waiter of pending) {
      if (occurrences(output, waiter.text) >= waiter.count) waiter.resolve();
      else if (ended) waiter.reject(Error('Runner exited before output: ' + waiter.text + '\n' + output));
      else continue;
      pending.delete(waiter);
    }
  }
  const exited = run({write(text) { output += text; wake(); }, signal:controller.signal})
    .then(result => { output += result.rawOutput; return {exitCode:result.exitCode}; })
    .finally(() => { ended = true; wake(); });
  // The fixture owns the runner even when the caller fails before
  // awaiting exited. Teardown will propagate a genuine runner error.
  exited.catch(error => { for (const waiter of pending) waiter.reject(error); });
  return {
    exited,
    get output() { return output; },
    waitForOutput(text, count = 1) {
      const waiter = {...Promise.withResolvers(), text, count};
      pending.add(waiter);
      wake();
      return waiter.promise;
    },
    async dispose() {
      if (!ended) controller.abort();
      await exited;
    },
  };
}

export function interactiveProcess(script, args, {cwd, env, cleanup} = {}) {
  let output = '', ended = false;
  const pending = new Set();
  const child = spawn(process.execPath, [script, ...args], {
    cwd, env, detached:process.platform !== 'win32', stdio:['pipe', 'pipe', 'pipe'],
  });
  function wake() {
    for (const waiter of pending) {
      if (occurrences(output, waiter.text) >= waiter.count) waiter.resolve();
      else if (ended) waiter.reject(Error('Runner exited before output: ' + waiter.text + '\n' + output));
      else continue;
      pending.delete(waiter);
    }
  }
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      wake();
    });
  }
  const exited = new Promise((resolve, reject) => {
    let failure;
    child.once('error', error => { failure = error; });
    child.once('close', (exitCode, signal) => {
      ended = true;
      wake();
      try { cleanup?.(); } catch {}
      if (failure) reject(failure);
      else resolve({exitCode, signal});
    });
  });
  exited.catch(error => { for (const waiter of pending) waiter.reject(error); });
  function signalGroup(signal) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  return {
    process: child,
    exited,
    get output() { return output; },
    outputLines() {
      return output.split('\n').filter(line => line.startsWith('%%')).map(line => line.slice(2).trim());
    },
    write(data) { child.stdin?.write(data); },
    clearOutput() { output = ''; },
    waitForOutput(text, count = 1) {
      const waiter = {...Promise.withResolvers(), text, count};
      pending.add(waiter);
      wake();
      return waiter.promise;
    },
    kill(signal = 'SIGINT') { signalGroup(signal); },
    async dispose() {
      if (!ended) signalGroup('SIGKILL');
      await exited;
    },
  };
}
