// Conformance-only fixture. Execute the pinned Microsoft *test server* with
// the matching development dependencies. Keep both sockets on loopback and
// give each worker fresh ports, so tests can change routes without interference.
import { readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import ts from '../bench/node_modules/typescript/lib/typescript.js';

const require = createRequire(import.meta.url);
const { utils } = require('../bench/node_modules/playwright-core/lib/coreBundle.js');
const { debug, mime, ws, wsServer } = require('../bench/node_modules/playwright-core/lib/utilsBundle.js');
const root = fileURLToPath(new URL('../.reference/playwright/tests/',import.meta.url));
const file = join(root,'config/testserver/index.ts');
const transpiled = ts.transpileModule(readFileSync(file, 'utf8'), {
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true},
  fileName:file,
});
function local(factory) {
  return (...args) => {
    const server = factory(...args);
    const listen = server.listen.bind(server);
    server.listen = () => listen(0, '127.0.0.1');
    return server;
  };
}
const deps = {
  mime, debug, ws:{WebSocket:ws,WebSocketServer:wsServer},
  '../../../packages/playwright-core/lib/coreBundle':{
    utils:{createHttpServer:local(utils.createHttpServer),createHttpsServer:local(utils.createHttpsServer)},
  },
};
const exports = {};
const init = compileFunction(transpiled.outputText,['exports','require','__dirname'],{filename:file});
init(exports, key => Object.hasOwn(deps,key) ? deps[key] : require(key), dirname(file));
export const { TestServer } = exports;


async function open(secure) {
  const dir = join(root,'assets');
  const server = secure ? await TestServer.createHTTPS(dir,0) : await TestServer.create(dir,0);
  const {port,address} = server._server.address();
  if (address !== '127.0.0.1') { await server.stop(); throw Error('Expected loopback server'); }
  server.PORT = port;
  for (const key of ['PREFIX','CROSS_PROCESS_PREFIX','EMPTY_PAGE','HOST','HELLO_WORLD'])
    server[key] = server[key].replace(/:0(?=\/|$)/, ':' + port);
  server.enableHTTPCache(join(dir,'cached'));
  return server;
}

// The upstream redirect tests visit localhost, 127.0.0.1 and [::1] on
// the same port. Share the HTTP parser and route table, never bind a wildcard.
async function listenIPv6(server) {
  const sockets = new Set();
  const listener = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    server._server.emit('connection', socket);
  });
  listener.listen({host:'::1', port:server.PORT, ipv6Only:true});
  try { await once(listener, 'listening'); }
  catch (error) {
    // IPv4 fixtures still work on hosts without IPv6. Tests requiring ::1
    // will report the actual connection error on such hosts.
    if (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT') return;
    throw error;
  }
  return {
    reset() { for (const socket of sockets) socket.destroy(); },
    close() {
      this.reset();
      return new Promise(resolve => listener.close(resolve));
    },
  };
}

// The OS picks an available IPv4 port without reserving the IPv6 half.
// Discard a conflicting pair before exposing any fixture to the test.
async function openPair(secure) {
  for (let attempt = 0; ; ++attempt) {
    const server = await open(secure);
    try {
      return {server, ipv6:await listenIPv6(server)};
    } catch (error) {
      await server.stop();
      if (error.code !== 'EADDRINUSE' || attempt >= 3) throw error;
    }
  }
}

export async function createServers() {
  const {server, ipv6} = await openPair(false);
  let httpsServer, secureIPv6;
  try {
    ({server:httpsServer, ipv6:secureIPv6} = await openPair(true));
  } catch (error) {
    await Promise.all([ipv6?.close(), server.stop()]);
    throw error;
  }
  return {
    server, httpsServer,
    reset() { ipv6?.reset(); secureIPv6?.reset(); server.reset(); httpsServer.reset(); },
    async stop() { await Promise.all([ipv6?.close(), secureIPv6?.close(), server.stop(), httpsServer.stop()]); },
  };
}
