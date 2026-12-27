// Web server lifecycle of the inline adapter. No upstream checkout or browser.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { beginWebServers, prefixOutput } from './reference-web-server.mjs';

async function freePort() {
  const server = createServer();
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const {port} = server.address();
  await new Promise(done => server.close(done));
  return port;
}

async function start(servers, {label, env = {}} = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'blood-web-'));
  const prepare = server => ({...server, cwd});
  try {
    const host = await beginWebServers(cwd, env,
      Array.isArray(servers) ? servers.map(prepare) : prepare(servers), Infinity, {label});
    return {host, stopped:await host.finish()};
  } finally { rmSync(cwd, {recursive:true, force:true}); }
}

const script = port => `node -e "
  console.log('out');
  console.error('err');
  require('http').createServer((req, res) => {
    if (req.headers.accept !== '*/*') res.statusCode = 500;
    res.end();
  }).listen(${port}, '127.0.0.1');
"`;

const running = pid => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

test('every output line carries the server name', () => {
  assert.equal(prefixOutput('a\nb\n'), '[WebServer] a\n[WebServer] b\n');
  assert.equal(prefixOutput('a', 'Mock'), '[Mock] a');
});

test('a url is probed with Accept and only requested streams are forwarded', async () => {
  const port = await freePort();
  const {host, stopped} = await start({command:script(port), url:'http://127.0.0.1:' + port});
  assert.deepEqual(host.errors, []);
  assert.deepEqual(stopped.errors, []);
  assert.equal(stopped.stdout, '');
  assert.equal(stopped.stderr, '[WebServer] err\n');
});

test('a single port provides the base URL, an array does not', async () => {
  const port = await freePort();
  const server = {command:script(port), port, stdout:'pipe', stderr:'ignore'};
  const single = await start(server);
  assert.equal(single.host.changes.PLAYWRIGHT_TEST_BASE_URL, 'http://localhost:' + port);
  assert.equal(single.stopped.output, '[WebServer] out\n');
  const list = await start([server]);
  assert.equal(list.host.changes.PLAYWRIGHT_TEST_BASE_URL, undefined);
});

test('an unset server variable is removed and wait groups are exported', async () => {
  const {host, stopped} = await start({
    command:`node -e "console.log('port=' + process.env.PLAYWRIGHT_TEST); setInterval(() => {}, 1000)"`,
    env:{PLAYWRIGHT_TEST:null}, wait:{stdout:{source:'port=(?<my_port>\\w+)', flags:''}}, stdout:'pipe',
  });
  assert.deepEqual(host.errors, []);
  assert.equal(host.changes.MY_PORT, 'undefined');
  assert.match(stopped.stdout, /port=undefined/);
});

test('startup failures use Playwright messages', async () => {
  const port = await freePort();
  const cases = [
    [{command:'', url:'http://127.0.0.1:' + port}, 'Error: config.webServer.command cannot be empty'],
    [{command:'exit 3', port}, 'Error: Process from config.webServer was not able to start. Exit code: 3'],
    [{command:'node -e "setTimeout(() => {}, 5000)"', port, timeout:200},
      'Error: Timed out waiting 200ms from config.webServer.'],
  ];
  for (const [server, message] of cases) {
    const {host} = await start(server);
    assert.deepEqual(host.errors.map(error => error.message), [message]);
  }
  const project = await start({command:''}, {label:'projects[local].webServer'});
  assert.equal(project.host.errors[0].message, 'Error: projects[local].webServer.command cannot be empty');
});

test('cleanup kills servers that ignore the graceful signal, including children', async () => {
  const {host, stopped} = await start({
    command:`node -e "
      process.on('SIGTERM', () => console.log('refused'));
      const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
      console.log('pids ' + process.pid + ' ' + child.pid);
      setInterval(() => {}, 1000);
    "`,
    stdout:'pipe', wait:{stdout:{source:'pids \\d+ \\d+', flags:''}},
    gracefulShutdown:{signal:'SIGTERM', timeout:200},
  });
  assert.deepEqual(host.errors, []);
  assert.match(stopped.stdout, /\[WebServer\] refused/);
  const pids = /pids (\d+) (\d+)/.exec(stopped.stdout).slice(1).map(Number);
  // A killed process may still await reaping by init for a moment.
  for (let i = 0; i < 40 && pids.some(running); ++i) await new Promise(done => setTimeout(done, 25));
  assert.deepEqual(pids.filter(running), []);
});

test('onOutput streams stdout before server is ready and abort interrupts without timeout error', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'blood-web-live-'));
  const port = await freePort();
  const controller = new AbortController();
  let live = '';
  try {
    const started = await beginWebServers(cwd, {}, {
      command: `node -e "console.log('early line'); console.log('READY_MARKER'); setInterval(() => {}, 1000)"`,
      port, cwd, stdout: 'pipe', timeout: 3000,
    }, Infinity, {
      signal: controller.signal,
      onOutput(stream, chunk) {
        live += chunk;
        if (live.includes('READY_MARKER') && !controller.signal.aborted) controller.abort(Error('SIGINT'));
      },
    });
    const stopped = await started.finish();
    assert.match(live, /\[WebServer\] early line/);
    assert.match(stopped.stdout, /\[WebServer\] early line/);
    assert.doesNotMatch(stopped.output, /Timed out waiting 3000ms/);
    assert.doesNotMatch(started.errors.map(e => e.message).join('\n'), /Timed out waiting 3000ms/);
  } finally { rmSync(cwd, {recursive:true, force:true}); }
});
