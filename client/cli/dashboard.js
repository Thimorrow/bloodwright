// A small loopback page. It shares the session daemons' control protocol, so
// kill-all stops it without trusting a recorded process id.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
import { socketPath } from './registry.js';
import { annotationServer } from './annotation-server.js';

import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { WebSocketPeer } from '../browser-server.js';
import { dashboardSocket } from './dashboard-browser.js';
import { listServers, listSessions, request, root } from './registry.js';
import { chromium } from '../index.js';

const {file, port, session, workspace, bindTitle} = JSON.parse(process.argv[2]);
const token = randomUUID();
const pageHTML = readFileSync(new URL('./dashboard.html', import.meta.url), 'utf8').replace('DASHBOARD_TOKEN', token);

async function inventory(tabs) {
  const sources = listSessions(workspace, true).map(({config}) => ({
    name:config.name, capture:config.workspaceDir === workspace, dir:config.workspaceDir, socketPath:config.socketPath,
  }));
  for (const server of await listServers()) {
    if (!isAbsolute(server.endpoint) || server.metadata?.dashboardApp) continue;
    sources.push({name:server.title, dir:server.workspaceDir, socketPath:dashboardSocket(server.endpoint)});
  }
  sources.sort((a, b) => Number(b.dir === workspace) - Number(a.dir === workspace));
  const result = await Promise.all(sources.map(async source => {
    const call = args => request({config:source}, {...args, method:'dashboard'});
    const {contexts} = await call({action:'list'}).catch(() => ({}));
    if (!contexts) return [];
    for (const tab of contexts.flat()) tabs.set(tab.id, call);
    const dir = source.dir || 'Browser servers';
    const label = dir === homedir() || dir.startsWith(homedir() + '/') ? '~' + dir.slice(homedir().length) : dir;
    return (contexts.length ? contexts : [[]]).map(pages => ({name:source.name, capture:source.capture, dir:label, pages}));
  }));
  return result.flat();
}

const annotations = annotationServer(workspace, session);
function serveViewer(peer) {
  let tabs = new Map(), selected, closed = false, previous, chain = Promise.resolve();
  const held = new Set();
  const send = data => peer.send(JSON.stringify(data));
  async function release() {
    const call = tabs.get(selected);
    for (const key of held) await call?.({tab:selected, action:'up', key}).catch(() => {});
    held.clear();
  }
  async function handle({action, tab, key, url}) {
    if (action === 'select') {
      if (!tabs.has(tab)) return;
      await release();
      selected = tab;
      send({selected});
    } else if (action === 'release') await release();
    else if (selected && ['down','up','text','navigate'].includes(action)) {
      if (action === 'down') held.add(key);
      if (action === 'up') held.delete(key);
      const result = await tabs.get(selected)?.({action, tab:selected, key, url});
      if (result?.url) send({url:result.url});
    }
  }
  async function refresh() {
    if (closed) return;
    try {
      if (annotations.active()) return send({annotate:true});
      const current = new Map();
      const groups = await inventory(current);
      const encoded = JSON.stringify(groups);
      if (encoded !== previous) {
        if (!current.has(selected)) { await release(); selected = undefined; }
        tabs = current;
        previous = encoded;
        send({groups, session});
      }
      const tab = selected;
      if (tab && !peer.socket.writableLength) {
        const {image} = await tabs.get(tab)({action:'frame', tab});
        if (selected === tab) send({image});
      }
    } catch (error) { send({error:error.message}); }
    if (!closed) setTimeout(refresh, 180);
  }
  let authenticated = false;
  peer.on('message', raw => {
    if (raw.length > 8192) return peer.close(1009);
    if (!authenticated) {
      if (raw !== token) return peer.close(1008);
      authenticated = true;
      return void refresh();
    }
    chain = chain.then(() => handle(JSON.parse(raw))).catch(error => send({error:error.message}));
  });
  peer.on('close', () => { closed = true; void chain.then(release); });
}
async function main() {
  const listen = (server, ...args) => new Promise((done, reject) => server.once('error', reject).listen(...args, done));
  // Reject DNS rebinding and cross-origin control of local sessions.
  const web = createHttpServer((request, response) => {
    const {port} = web.address();
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) return response.writeHead(403).end();
    if (request.url !== '/') return annotations.serve(request, response).catch(error => {
      if (!response.headersSent) response.writeHead(400).end(error.message);
      else response.destroy();
    });
    response.writeHead(200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store',
      'content-security-policy':"frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
      'cross-origin-resource-policy':'same-origin'});
    response.end(pageHTML);
  });
  web.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    if (req.url !== '/ws' || req.headers.host !== new URL(url).host || req.headers.origin !== url ||
        !key || req.headers['sec-websocket-version'] !== '13') return socket.destroy();
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    serveViewer(new WebSocketPeer(socket, {head}));
  });
  await listen(web, port, '127.0.0.1');
  const url = `http://127.0.0.1:${web.address().port}`;

  const socketFile = socketPath(file);
  const namedPipe = process.platform === 'win32';
  let stopping = false;
  let app, exiting = false;
  const exit = async () => {
    if (exiting) return;
    exiting = true;
    await app?.close().catch(() => {});
    rmSync(file, {force:true});
    if (!namedPipe) rmSync(socketFile, {force:true});
    process.exit();
  };
  const control = createServer(socket => {
    let text = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      if (text.length > 4096) return socket.destroy();
      if (!text.endsWith('\n')) return;
      let method, session;
      try { ({method, session} = JSON.parse(text)); }
      catch { return socket.destroy(); }
      if (method === 'annotate') return annotations.start(socket, session);
      stopping = method === 'stop';
      socket.end(JSON.stringify(method === 'pid' ? {pid:process.pid} : {}) + '\n', () => { if (stopping) exit(); });
    });
  });
  if (!namedPipe) rmSync(socketFile, {force:true});
  await listen(control, socketFile);
  if (!namedPipe) chmodSync(socketFile, 0o600);
  mkdirSync(dirname(file), {recursive:true, mode:0o700});
  writeFileSync(file, JSON.stringify({socketPath:socketFile, url, port, workspace}), {mode:0o600});
  setInterval(() => { if ((!namedPipe && !existsSync(socketFile)) || !existsSync(file)) exit(); }, 1000).unref();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, exit);
  if (bindTitle) {
    app = await chromium.launch({driverPath:join(root, 'form-test')});
    const page = await app.newPage();
    await page.goto(url);
    await app.bind(bindTitle, {metadata:{dashboardApp:true}});
    page.on('close', exit);
    app.on('disconnected', exit);
  }
  process.stdout.write('ready\n');
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
