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
    server.listen = (port = 0) => listen(typeof port === 'number' ? port : 0, '127.0.0.1');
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


async function open(secure, loopback) {
  const dir = join(root,'assets');
  const server = secure ? await TestServer.createHTTPS(dir,0,loopback) : await TestServer.create(dir,0,loopback);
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
async function openPair(secure, loopback) {
  for (let attempt = 0; ; ++attempt) {
    const server = await open(secure, loopback);
    try {
      return {server, ipv6:await listenIPv6(server)};
    } catch (error) {
      await server.stop();
      if (error.code !== 'EADDRINUSE' || attempt >= 3) throw error;
    }
  }
}

// The pinned proxy and SOCKS fixtures. Only library specs with 'proxy' in
// their name and the client certificate spec use them. The spec host resolves their own imports.
async function openProxies() {
  const [{TestProxy}, {MockSocksServer}] = await Promise.all(['proxy', 'serverFixtures'].map(name =>
    import(new URL('../.reference/playwright/tests/config/' + name + '.ts', import.meta.url))));
  const proxyServer = new TestProxy(0);
  proxyServer._server.listen(0, '127.0.0.1');
  await once(proxyServer._server, 'listening');
  proxyServer.PORT = proxyServer._server.address().port;
  proxyServer.HOST = 'localhost:' + proxyServer.PORT;
  proxyServer.URL = 'http://' + proxyServer.HOST;
  const ipv6 = await listenIPv6(proxyServer);
  const socks = new MockSocksServer();
  await socks.listen(0, '127.0.0.1');
  return {
    proxyServer, socksPort:socks._socksProxy.port(),
    async stop() { await Promise.all([ipv6?.close(), proxyServer.stop(), socks.close()]); },
  };
}

export async function createServers(withProxies = false, loopback) {
  // 10.0.2.2 is the Android emulator's route to the host loopback.
  // Only the advertised URL changes. All listeners stay on localhost.
  if (loopback !== undefined && loopback !== '10.0.2.2') throw Error('Unsupported fixture host');
  const {server, ipv6} = await openPair(false, loopback);
  let httpsServer, secureIPv6, proxies;
  try {
    ({server:httpsServer, ipv6:secureIPv6} = await openPair(true, loopback));
    if (withProxies) proxies = await openProxies();
  } catch (error) {
    await Promise.all([ipv6?.close(), secureIPv6?.close(), server.stop(), httpsServer?.stop()]);
    throw error;
  }
  return {
    server, httpsServer, proxyServer:proxies?.proxyServer, socksPort:proxies?.socksPort,
    reset() { ipv6?.reset(); secureIPv6?.reset(); server.reset(); httpsServer.reset(); proxies?.proxyServer.reset(); },
    async stop() { await Promise.all([ipv6?.close(), secureIPv6?.close(), server.stop(), httpsServer.stop(), proxies?.stop()]); },
  };
}
