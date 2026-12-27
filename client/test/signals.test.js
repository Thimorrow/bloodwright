import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerServerLifecycle } from '../browser-server.js';
import { RemoteServer, RunServer } from '../../tools/reference-remote-server.mjs';

const browserServerPath = fileURLToPath(new URL('../browser-server.js', import.meta.url));
const remoteServerPath = fileURLToPath(new URL('../../tools/reference-remote-server.mjs', import.meta.url));

function spawnNodeScript(code, extraEnv = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, BLOOD_UPSTREAM_REFERENCE: '1', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const waiters = new Set();
  const append = chunk => {
    output += chunk.toString();
    for (const notify of waiters) notify();
  };
  child.stdout.on('data', append);
  child.stderr.on('data', append);
  const exited = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const waitFor = async substring => {
    while (!output.includes(substring)) {
      const done = await Promise.race([
        exited.then(() => true),
        new Promise(resolve => {
          const notify = () => { waiters.delete(notify); resolve(false); };
          waiters.add(notify);
        }),
      ]);
      if (done && !output.includes(substring))
        throw new Error(`Process exited before "${substring}". Output:\n${output}`);
    }
  };
  return { child, getOutput: () => output, exited, waitFor };
}

function makeFakeChildProcess() {
  return ({ command, env }) => {
    const proc = spawn(command[0], command.slice(1), {
      env: { ...process.env, ...env },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const wrapper = {
      process: proc,
      output: '',
      onOutput: undefined,
      exited: new Promise(resolve => proc.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))),
    };
    wrapper.exitCode = wrapper.exited.then(r => r.exitCode);
    wrapper.kill = async (signal = 'SIGKILL') => {
      try { process.kill(-proc.pid, signal); } catch {}
      return wrapper.exited;
    };
    const append = chunk => {
      wrapper.output += chunk.toString();
      wrapper.onOutput?.(chunk);
    };
    proc.stdout.on('data', append);
    proc.stderr.on('data', append);
    return wrapper;
  };
}

test('signal handlers shut down gracefully on SIGINT, SIGTERM, and SIGHUP', async () => {
  for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 0], ['SIGHUP', 0]]) {
    const proc = spawnNodeScript(`
      import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
      let unregister;
      const timer = setInterval(() => {}, 10000);
      unregister = registerServerLifecycle({
        gracefullyClose: async () => {
          clearInterval(timer);
          unregister();
          console.log('graceful-close');
        },
        kill: () => {
          clearInterval(timer);
          unregister();
          console.log('force-kill');
        },
      });
      console.log('ready');
    `);
    await proc.waitFor('ready');
    process.kill(proc.child.pid, signal);
    const result = await proc.exited;
    assert.equal(result.code, expectedCode, `${signal} exit code; output:\n${proc.getOutput()}`);
    assert.equal(result.signal, null);
    assert.match(proc.getOutput(), /graceful-close/);
    assert.doesNotMatch(proc.getOutput(), /force-kill/);
  }
});

test('double SIGINT force-kills stalled shutdown and exits 130', async () => {
  const proc = spawnNodeScript(`
    import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
    let unregister;
    const timer = setInterval(() => {}, 10000);
    unregister = registerServerLifecycle({
      gracefullyClose: async () => {
        console.log('stalled');
        return new Promise(() => {});
      },
      kill: () => {
        clearInterval(timer);
        unregister();
        console.log('killed');
      },
    });
    console.log('ready');
  `);
  await proc.waitFor('ready');
  process.kill(proc.child.pid, 'SIGINT');
  await proc.waitFor('stalled');
  process.kill(proc.child.pid, 'SIGINT');
  const result = await proc.exited;
  assert.equal(result.code, 130, proc.getOutput());
  assert.match(proc.getOutput(), /killed/);
});

test('SIGINT then SIGTERM kills stalled shutdown and exits 0; SIGTERM then SIGINT exits 130', async () => {
  for (const [first, second, expectedCode] of [['SIGINT', 'SIGTERM', 0], ['SIGTERM', 'SIGINT', 130]]) {
    const proc = spawnNodeScript(`
      import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
      let unregister;
      let closing = false;
      const timer = setInterval(() => {}, 10000);
      unregister = registerServerLifecycle({
        gracefullyClose: async () => {
          if (closing) {
            clearInterval(timer);
            unregister();
            console.log('killed');
            return;
          }
          closing = true;
          console.log('stalled');
          return new Promise(() => {});
        },
        kill: () => {
          clearInterval(timer);
          unregister();
          console.log('killed');
        },
      });
      console.log('ready');
    `);
    await proc.waitFor('ready');
    process.kill(proc.child.pid, first);
    await proc.waitFor('stalled');
    process.kill(proc.child.pid, second);
    const result = await proc.exited;
    assert.equal(result.code, expectedCode, `${first}+${second}; output:\n${proc.getOutput()}`);
    assert.match(proc.getOutput(), /killed/);
  }
});

test('process.exit invokes cleanup and removes temp dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-signal-test-'));
  assert.equal(existsSync(dir), true);
  const proc = spawnNodeScript(`
    import { rmSync } from 'node:fs';
    import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
    registerServerLifecycle({
      gracefullyClose: async () => {},
      kill: () => { rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }); },
    });
    console.log('ready');
    setTimeout(() => process.exit(42), 50);
  `);
  await proc.waitFor('ready');
  const result = await proc.exited;
  assert.equal(result.code, 42);
  assert.equal(existsSync(dir), false);
});

test('default SIGTERM handling is restored after unregistering server', async () => {
  const proc = spawnNodeScript(`
    import http from 'node:http';
    import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
    const unregister = registerServerLifecycle({
      gracefullyClose: async () => {},
      kill: () => {},
    });
    unregister();
    http.createServer(() => {}).listen(0, '127.0.0.1', () => console.log('ready'));
  `);
  await proc.waitFor('ready');
  process.kill(proc.child.pid, 'SIGTERM');
  const result = await proc.exited;
  assert.equal(result.code, null);
  assert.equal(result.signal, 'SIGTERM');
});

test('RemoteServer and RunServer manage worker lifecycle and output parsing', async () => {
  const remote = new RemoteServer();
  const fakeChild = makeFakeChildProcess();
  const startStopScript = `
    import http from 'node:http';
    console.log('(wsEndpoint=>none)');
    console.log('(closed=>success)');
    http.createServer(() => {}).listen(0, '127.0.0.1');
  `;
  remote._process = fakeChild({ command: [process.execPath, '--input-type=module', '-e', startStopScript] });
  let index = 0;
  remote._process.onOutput = () => {
    let match;
    while ((match = remote._process.output.substring(index).match(/\(([^()]+)=>([^()]+)\)/))) {
      remote._addOutput(match[1], match[2]);
      index += match.index + match[0].length;
    }
  };
  assert.equal(await remote.out('wsEndpoint'), 'none');
  assert.equal(await remote.out('closed'), 'success');
  process.kill(remote.child().pid, 'SIGTERM');
  assert.equal(await remote.childExitCode(), null);
  assert.equal(await remote.childSignal(), 'SIGTERM');

  // Verify RunServer rejects clearly if worker exits before printing Listening on.
  const runServer = new RunServer();
  await assert.rejects(
    runServer.start(({ command }) => fakeChild({
      command: [process.execPath, '-e', 'console.error("boom"); process.exit(7);'],
    })),
    /run-server exited early \(code=7/,
  );

  // Verify real remote-server worker script handles --launch-server exitOnFile path.
  const tempRoot = mkdtempSync(join(tmpdir(), 'blood-remote-test-'));
  try {
    const exitFile = join(tempRoot, 'exit.file');
    const child = spawn(process.execPath, [
      remoteServerPath,
      '--launch-server',
      JSON.stringify({ browserTypeName: 'chromium', launchOptions: {}, startStopAndRunHttp: true }),
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk.toString(); });
    while (!out.includes('(closed=>success)')) {
      if (child.exitCode !== null) throw new Error('worker exited early: ' + out);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    writeFileSync(exitFile, 'ok');
    process.kill(child.pid, 'SIGTERM');
    const [code, signal] = await once(child, 'close');
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('registerServerLifecycle enforces per-signal opt-out', async () => {
  const proc = spawnNodeScript(`
    import { registerServerLifecycle } from ${JSON.stringify(browserServerPath)};
    registerServerLifecycle({
      signals: { SIGINT: false, SIGTERM: true, SIGHUP: false },
      gracefullyClose: async () => { console.log('unexpected-graceful'); },
      kill: () => {},
    });
    setInterval(() => {}, 10000);
    console.log('ready');
  `);
  await proc.waitFor('ready');
  process.kill(proc.child.pid, 'SIGINT');
  const result = await proc.exited;
  assert.equal(result.code, null);
  assert.equal(result.signal, 'SIGINT');
  assert.doesNotMatch(proc.getOutput(), /unexpected-graceful/);
});
