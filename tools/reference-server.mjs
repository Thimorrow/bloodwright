// Conformance-only fixture. Execute the pinned Microsoft *test server* with
// the matching development dependencies. Keep both sockets on loopback and
// give each worker fresh ports, so tests can change routes without interference.
import { readFileSync } from 'node:fs';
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

async function open(secure) {
  const dir = join(root,'assets');
  const {TestServer} = exports;
  const server = secure ? await TestServer.createHTTPS(dir,0) : await TestServer.create(dir,0);
  const {port,address} = server._server.address();
  if (address !== '127.0.0.1') { await server.stop(); throw Error('Expected loopback server'); }
  server.PORT = port;
  for (const key of ['PREFIX','CROSS_PROCESS_PREFIX','EMPTY_PAGE','HOST','HELLO_WORLD'])
    server[key] = server[key].replace(/:0(?=\/|$)/, ':' + port);
  server.enableHTTPCache(join(dir,'cached'));
  return server;
}

export async function createServers() {
  const server = await open(false);
  let httpsServer;
  try { httpsServer = await open(true); }
  catch (error) { await server.stop(); throw error; }
  return {
    server, httpsServer,
    reset() { server.reset(); httpsServer.reset(); },
    async stop() { await Promise.all([server.stop(),httpsServer.stop()]); },
  };
}
