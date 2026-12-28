// Reverse CDP transport for the pinned extension in a fresh test browser.
// Only the extension's own Allow flow can initiate this connection.
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync, realpathSync, watch, readFileSync} from 'node:fs';
import {once} from 'node:events';
import {join, dirname, basename} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {WebSocketServer} from './reference-ws.mjs';

const id = 'mmlmfjhmonkocbjadbfplnigmagldckm';
const origin = 'chrome-extension://' + id;
const {extension, timeout} = JSON.parse(process.env.BLOOD_BROWSER_SETUP);
const {profile, directory, name, group, color, protocol, background} = extension;
const stub = fileURLToPath(new URL('../.reference/playwright/tests/extension/chrome-stub.js', import.meta.url));
const root = dirname(directory);
const send = data => process.stdout.write(data + '\0');
if (process.env.BLOOD_UPSTREAM_REFERENCE !== '1' || dirname(root) !== realpathSync(tmpdir()) ||
    !/^blood-reference-\w+$/.test(basename(root)) || realpathSync(root) !== root ||
    !['extension-user-data-dir', 'user-data-dir', 'empty-profile', 'google-chrome', 'google-chrome-beta',
      'google-chrome-unstable', 'google-chrome-canary', 'chromium', 'microsoft-edge'].includes(basename(directory)) ||
    !/^(Default|Profile \d+)$/.test(profile) || (existsSync(directory) && realpathSync(directory) !== directory))
  throw Error('Expected the temporary Chromium extension fixture');

const recorder = join(root, 'fake-chrome.sh');
if (extension.recorder) {
  // The upstream argument recorder does not launch a browser or connect.
  // Never run an arbitrary --executable-path from a reference test.
  const expected = `#!/bin/bash\nprintf '%s\\n' "$@" > "${join(root, 'fake-chrome-args.txt')}"`;
  if (realpathSync(recorder) !== recorder || readFileSync(recorder, 'utf8') !== expected)
    throw Error('Unknown reference executable');
} else if (!existsSync(join(directory, profile, 'Extensions', id))) {
  const reason = `Playwright Extension not found in "${join(directory, profile)}"`;
  send(JSON.stringify({method:'Transport.closed', params:{reason}}));
  await new Promise(resolve => process.stdout.end(resolve));
  process.exit();
} else if (basename(directory) !== 'extension-user-data-dir' || !existsSync(join(directory, 'DevToolsActivePort'))) {
  throw Error('A running temporary Chromium extension fixture is required');
}

const path = '/extension/' + randomUUID();
let active;
const server = new WebSocketServer({host:'127.0.0.1', port:0, path, verifyClient({origin:source, req}, done) {
  const local = req.headers.host === '127.0.0.1:' + server.address().port;
  // Only the pinned extension can become the transport. Once occupied,
  // local non-browser clients get the protocol's duplicate connection close.
  done(local && (source === origin || (!!active && source === undefined)), 403);
}});
await once(server, 'listening');
const url = new URL(origin + '/connect.html');
url.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1:' + server.address().port + path);
url.searchParams.set('client', JSON.stringify({name}));
url.searchParams.set('protocolVersion', protocol ?? '3');
if (group === false) url.searchParams.set('tabGroup', 'false');
else {
  if (extension.title) url.searchParams.set('tabGroupTitle', extension.title);
  if (color) url.searchParams.set('tabGroupColor', color);
}
if (background) url.searchParams.set('background', 'true');
let stopped = false;
function stop(reason) {
  if (stopped) return;
  stopped = true;
  clearTimeout(timer);
  server.close();
  active?.close();
  child.kill();
  if (reason) send(JSON.stringify({method:'Transport.closed', params:{reason}}));
  process.stdout.end(() => process.exit());
}
const timer = setTimeout(() => stop('Extension approval timed out'), extension.connectTimeout ?? timeout);
// No browser executable in the stub environment. It may open a tab in the
// existing fixture only, never start its own unsandboxed browser.
const args = ['--user-data-dir=' + directory, '--profile-directory=' + profile, ...(background ? ['--open-in-background'] : []), url.href];
const child = spawn(extension.recorder ? recorder : process.execPath, extension.recorder ? args : [stub, ...args],
  {env:{PATH:process.env.PATH}, stdio:'ignore'});
child.on('error', error => stop(error.message));
child.on('exit', code => { if (code) stop('Could not open extension approval page'); });
server.on('connection', socket => {
  if (active) return socket.close(1000, 'Another extension connection already established');
  active = socket;
  clearTimeout(timer);
  socket.on('message', data => send(data.toString()));
  socket.on('error', error => stop(error.message));
  socket.on('close', (_, reason) => stop(reason.toString() || 'Extension disconnected'));
  send(JSON.stringify({method:'Transport.opened', params:{}}));
});
// A test can end while the user is still deciding. Signal cancellation
// without waiting for the driver's pending command to time out.
if (extension.cancel && dirname(extension.cancel) === dirname(directory)) {
  const cancel = () => { if (existsSync(extension.cancel)) stop('Extension connection cancelled'); };
  watch(dirname(directory), cancel);
  cancel();
}
let pending = '';
process.stdin.setEncoding('utf8').on('data', data => {
  const messages = (pending + data).split('\0');
  pending = messages.pop();
  for (const message of messages) active.send(message);
}).on('end', () => stop());
