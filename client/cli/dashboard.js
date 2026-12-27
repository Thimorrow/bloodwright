// A small loopback page. It shares the session daemons' control protocol, so
// kill-all stops it without trusting a recorded process id.
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { dirname } from 'node:path';
import { socketPath } from './registry.js';

const {file, port} = JSON.parse(process.argv[2]);

async function main() {
  const listen = (server, ...args) => new Promise((done, reject) => server.once('error', reject).listen(...args, done));
  // The page holds no session data. Refusing other Host names still keeps a
  // rebound DNS name from reaching this server.
  const web = createHttpServer((request, response) => {
    const {port} = web.address();
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(request.headers.host)) return response.writeHead(403).end();
    response.writeHead(200, {'content-type':'text/html; charset=utf-8', 'cache-control':'no-store'});
    response.end('<!DOCTYPE html><title>Playwright in Blood</title><h1>Playwright in Blood</h1><p>Run <code>playwright-cli list</code> to see browser sessions.</p>');
  });
  await listen(web, port, '127.0.0.1');
  const url = `http://127.0.0.1:${web.address().port}`;

  const socketFile = socketPath(file);
  let stopping = false;
  const exit = () => {
    rmSync(file, {force:true});
    rmSync(socketFile, {force:true});
    process.exit();
  };
  const control = createServer(socket => {
    let text = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      if (text.length > 4096) return socket.destroy();
      if (!text.endsWith('\n')) return;
      let method;
      try { ({method} = JSON.parse(text)); }
      catch { return socket.destroy(); }
      stopping = method === 'stop';
      socket.end(JSON.stringify(method === 'pid' ? {pid:process.pid} : {}) + '\n', () => { if (stopping) exit(); });
    });
  });
  rmSync(socketFile, {force:true});
  await listen(control, socketFile);
  chmodSync(socketFile, 0o600);
  mkdirSync(dirname(file), {recursive:true, mode:0o700});
  writeFileSync(file, JSON.stringify({socketPath:socketFile, url, port}), {mode:0o600});
  setInterval(() => { if (!existsSync(socketFile)) exit(); }, 1000).unref();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, exit);
  process.stdout.write('ready\n');
}

main().catch(error => {
  console.error(error.message);
  process.exit(1);
});
