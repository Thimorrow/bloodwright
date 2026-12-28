// Playwright's `run-server`: every WebSocket client gets a browser of its own,
// which starts with the connection and ends with it.
import { mkdirSync } from 'node:fs';
import { Duplex } from 'node:stream';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { describeServer } from './shared-relay.js';
import { listen, registerServerLifecycle, serverVersion, socketUpstream } from './browser-server.js';
import { channelOf, dial, hostMatcher, socksServer, tunnelServer } from './socks.js';
import { chromium } from './index.js';

// Clients can only choose between a window and none. Paths, arguments and the
// environment of the server are not theirs to change.
function requestedOptions(headers) {
  const value = headers['x-playwright-launch-options'];
  if (!value) return {};
  let options;
  try { options = JSON.parse(value); } catch { throw Error('Invalid launch options'); }
  return typeof options?.headless === 'boolean' ? {headless:options.headless} : {};
}

export class PlaywrightServer {
  // Upstream's name for the browsers which are still in use.
  _dontReuseBrowsers = new Set();
  #options;
  #server;
  #starting = new Set();
  #unregister;
  #closing;

  constructor({mode = 'default', path, maxConnections = Infinity, artifactsDir, host, port, allowedHosts, launchOptions = {}} = {}) {
    if (mode !== 'default') throw Error('run-server only supports the default mode');
    if (!(maxConnections > 0)) throw TypeError('maxConnections must be a positive number');
    this.#options = {path, maxConnections, host, port, allowedHosts, launchOptions, artifactsDir:artifactsDir && resolve(artifactsDir)};
  }

  async listen(port = this.#options.port) {
    const {host, path, allowedHosts} = this.#options;
    this.#server = await listen(this.#connect, {host, port, wsPath:path, allowedHosts, version:serverVersion(),
      atCapacity:() => this.#starting.size + this._dontReuseBrowsers.size >= this.#options.maxConnections});
    this.#unregister = registerServerLifecycle({
      gracefullyClose:() => this.close(),
      kill:() => { for (const browser of this._dontReuseBrowsers) browser._driver.abort(Error('Server is exiting')); },
    });
    return this.#server.endpoint;
  }

  // Messages wait until the browser of this client has started.
  #connect = (deliver, closed, {peer, headers}) => {
    if ((headers['x-playwright-browser'] ?? 'chromium') !== 'chromium') {
      closed(1008, 'run-server only supports Chromium');
      return {send() {}, close() {}};
    }
    const {artifactsDir} = this.#options;
    let queue = [], upstream, browser, proxy, tunnel, finished = false;
    const start = (async () => {
      try {
        const pattern = headers['x-playwright-proxy'];
        if (pattern) {
          // The client checks the pattern again before it connects anywhere.
          const exposed = hostMatcher(pattern);
          tunnel = tunnelServer(channelOf(peer), Duplex);
          proxy = await socksServer((host, port) => exposed(host, port) ? tunnel.open(host, port) : dial(host, port));
        }
        if (finished) return;
        browser = await chromium.launch({...this.#options.launchOptions, ...requestedOptions(headers), args:['--remote-debugging-port=0'], proxy:proxy && {server:proxy.server}});
        this._dontReuseBrowsers.add(browser);
        if (finished) return;
        const open = describeServer(socketUpstream(browser._cdp), {artifactsDir, exposeNetwork:!!pattern});
        upstream = open(deliver, () => closed());
        for (const text of queue) upstream.send(text);
        queue = undefined;
      } catch (error) {
        // A close frame holds 123 bytes of text.
        closed(1011, Buffer.from('Failed to launch: ' + error.message.split('\n')[0]).subarray(0, 120).toString().replace(/\uFFFD+$/, ''));
      }
    })();
    this.#starting.add(start);
    void start.finally(() => this.#starting.delete(start));
    return {
      send(text) { if (upstream) upstream.send(text); else queue?.push(text); },
      tunnel:text => tunnel?.receive(text),
      close:() => {
        if (finished) return;
        finished = true;
        const end = (async () => {
          await start;
          upstream?.close();
          tunnel?.close();
          try { await browser?.close(); }
          catch (error) { process.emitWarning('Browser of a closed connection: ' + error.message); }
          finally { this._dontReuseBrowsers.delete(browser); await proxy?.close(); }
        })();
        this.#starting.add(end);
        void end.finally(() => this.#starting.delete(end));
      },
    };
  };

  close() {
    return this.#closing ??= (async () => {
      await this.#server?.close();
      while (this.#starting.size) await Promise.allSettled([...this.#starting]);
      await Promise.allSettled([...this._dontReuseBrowsers].map(browser => browser.close()));
      this.#unregister?.();
    })();
  }
}

const HELP = `Usage: ./pw run-server [OPTIONS]
  --port PORT                port to listen on, a free one by default
  --host HOST                interface to listen on, 127.0.0.1 by default
  --path PATH                endpoint path, a random secret by default
  --max-clients COUNT        maximum number of clients
  --artifacts-dir DIR        directory for videos
  --allowed-hosts HOSTS      accept only these comma separated Host headers
  --mode default             the only supported mode
  --unsafe                   accepted for compatibility, has no effect`;

async function main(args) {
  const {values, positionals} = parseArgs({args, allowPositionals:true, options:{
    port:{type:'string'}, host:{type:'string'}, path:{type:'string'}, 'max-clients':{type:'string'}, 'artifacts-dir':{type:'string'},
    'allowed-hosts':{type:'string'}, mode:{type:'string'}, unsafe:{type:'boolean'}, help:{type:'boolean', short:'h'},
  }});
  if (values.help) return void console.log(HELP);
  if (positionals.length > 1 || (positionals.length && positionals[0] !== 'run-server')) throw Error('Unknown argument\n' + HELP);
  const number = (name, value) => {
    if (value === undefined) return undefined;
    if (!/^\d{1,9}$/.test(value)) throw Error('--' + name + ' must be a number');
    return Number(value);
  };
  const artifactsDir = values['artifacts-dir'];
  if (artifactsDir) mkdirSync(artifactsDir, {recursive:true});
  const server = new PlaywrightServer({mode:values.mode, path:values.path, host:values.host, port:number('port', values.port),
    maxConnections:number('max-clients', values['max-clients']), artifactsDir, allowedHosts:values['allowed-hosts']?.split(',').map(host => host.trim())});
  // The parent ends the server by closing its input.
  process.stdin.on('close', () => { server.close().finally(() => process.exit(0)); });
  process.stdin.resume();
  console.log('Listening on ' + await server.listen());
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exit(1); });
