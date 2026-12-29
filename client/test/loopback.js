import { once } from 'node:events';
import { createServer } from 'node:net';

export async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

export function close(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

export async function listenWithCleanup(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  const port = await listen(server);
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return port;
}

export async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}
