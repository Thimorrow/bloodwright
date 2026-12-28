// Reference-suite remote server helper: implements startRemoteServer
// ('launchServer' and 'run-server' kinds) plus the worker entry point.
import cluster from 'node:cluster';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const WORKER_PATH = fileURLToPath(import.meta.url);
const RUN_SERVER = fileURLToPath(new URL('../client/run-server.mjs', import.meta.url));

export class RunServer {
  _process;
  _wsEndpoint;

  async start(childProcess, options = {}) {
    const command = [process.execPath, RUN_SERVER, 'run-server'];
    if (options.mode) command.push('--mode=' + options.mode);
    if (options.artifactsDir) command.push('--artifacts-dir=' + options.artifactsDir);
    if (options.unsafe) command.push('--unsafe');
    if (options.allowedHosts) command.push('--allowed-hosts=' + options.allowedHosts.join(','));
    // Extension mode keeps one browser alive between worker connections.
    if (options.mode === 'extension')
      command.splice(1, command.length - 1, WORKER_PATH, '--run-server', JSON.stringify(options));
    this._process = childProcess({command, env:{NODE_OPTIONS:process.env.NODE_OPTIONS, ...options.env}});

    const prefix = 'Listening on ';
    let done = false;
    this._wsEndpoint = await new Promise((resolve, reject) => {
      const check = () => {
        if (done) return;
        for (const line of this._process.output.split(/\r?\n/)) {
          if (line.startsWith(prefix)) {
            done = true;
            resolve(line.slice(prefix.length).trim());
            return;
          }
        }
      };
      this._process.onOutput = check;
      this._process.process.once('close', (code, signal) => {
        if (done) return;
        done = true;
        reject(new Error(`run-server exited early (code=${code}, signal=${signal}):\n${this._process.output}`));
      });
      check();
    });
  }

  wsEndpoint() {
    return this._wsEndpoint;
  }

  async close() {
    if (!this._process) return;
    if (this._process.process.exitCode === null && this._process.process.signalCode === null)
      await this._process.kill('SIGINT');
    else
      await this._process.exited;
  }
}

export class RemoteServer {
  _process;
  _output = new Map();
  _outputCallback = new Map();
  _browserType;
  _browser;
  _wsEndpoint;
  _closed = false;
  _exitError;

  async _start(childProcess, browserType, channel, remoteServerOptions = {}) {
    this._browserType = browserType;
    const browserOptions = browserType._playwright?._defaultLaunchOptions ?? { headless: true };
    const launchOptions = {
      args: browserOptions.args,
      headless: browserOptions.headless,
      channel: browserOptions.channel,
      executablePath: browserOptions.executablePath,
      handleSIGINT: true,
      handleSIGTERM: true,
      handleSIGHUP: true,
      logger: undefined,
    };
    if (remoteServerOptions.sharedBrowser)
      launchOptions._sharedBrowser = true;
    if (remoteServerOptions.artifactsDir)
      launchOptions.artifactsDir = remoteServerOptions.artifactsDir;
    const options = {
      browserTypeName: browserType.name(),
      channel,
      launchOptions,
      ...remoteServerOptions,
    };
    this._process = childProcess({
      command: [process.execPath, WORKER_PATH, '--launch-server', JSON.stringify(options)],
      env: { NODE_OPTIONS: process.env.NODE_OPTIONS },
    });

    let index = 0;
    const parse = () => {
      let match;
      while ((match = this._process.output.substring(index).match(/\(([^()]+)=>([^()]+)\)/))) {
        const key = match[1];
        const value = match[2];
        this._addOutput(key, value);
        index += match.index + match[0].length;
      }
    };
    this._process.onOutput = parse;
    this._process.process.once('close', (code, signal) => {
      parse();
      this._closed = true;
      this._exitError = new Error(
        `RemoteServer exited (code=${code}, signal=${signal}) before emitting expected output:\n${this._process.output}`
      );
      for (const [, waiter] of this._outputCallback) waiter.reject(this._exitError);
      this._outputCallback.clear();
    });

    this._wsEndpoint = await this.out('wsEndpoint');

    if (remoteServerOptions.url) {
      this._browser = await this._browserType.connect(this._wsEndpoint);
      const page = await this._browser.newPage();
      await page.goto(remoteServerOptions.url);
    }
  }

  _addOutput(key, value) {
    this._output.set(key, value);
    const waiter = this._outputCallback.get(key);
    this._outputCallback.delete(key);
    if (waiter) waiter.resolve(value);
  }

  async out(key) {
    if (this._output.has(key)) return this._output.get(key);
    if (this._closed) throw this._exitError ?? new Error(`RemoteServer closed before emitting "${key}"`);
    return new Promise((resolve, reject) => {
      this._outputCallback.set(key, { resolve, reject });
    });
  }

  wsEndpoint() {
    return this._wsEndpoint;
  }

  child() {
    return this._process.process;
  }

  async childExitCode() {
    return await this._process.exitCode;
  }

  async childSignal() {
    return (await this._process.exited).signal;
  }

  async close() {
    if (this._browser) {
      await this._browser.close().catch(() => {});
      this._browser = undefined;
    }
    if (!this._process) return;
    if (this._process.process.exitCode === null && this._process.process.signalCode === null) {
      void this._process.kill('SIGINT');
      const killTimer = setTimeout(() => void this._process.kill('SIGKILL'), 30000);
      killTimer.unref?.();
      try {
        await this.childExitCode();
      } finally {
        clearTimeout(killTimer);
      }
    } else {
      await this.childExitCode();
    }
  }
}

export function createStartRemoteServerFixture(test) {
  return async ({ childProcess, browserType, channel, mode }, use) => {
    test.skip(mode !== 'default', 'Starting remote server is not supported in remote modes');

    let server;
    const fn = async (kind, options) => {
      if (server) throw new Error('can only start one remote server');
      if (kind === 'launchServer') {
        const remoteServer = new RemoteServer();
        await remoteServer._start(childProcess, browserType, channel, options);
        server = remoteServer;
      } else {
        const runServer = new RunServer();
        await runServer.start(childProcess, {
          artifactsDir: options?.artifactsDir,
          unsafe: options?.unsafe,
          env: options?.env,
        });
        server = runServer;
      }
      return server;
    };
    await use(fn);
    if (server) {
      await server.close();
      // Give any connected browsers a chance to disconnect to avoid
      // poisoning the next test with quasi-alive browsers.
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };
}

// ------------------------------------------------------------ Worker mode

async function runLaunchServerWorker(rawOptions) {
  const {
    browserTypeName,
    launchOptions,
    stallOnClose,
    disconnectOnSIGHUP,
    exitOnFile,
    exitOnWarning,
    startStopAndRunHttp,
  } = JSON.parse(rawOptions);

  if (stallOnClose) {
    launchOptions.__testHookGracefullyClose = () => {
      console.log('(stalled=>true)');
      return new Promise(() => {});
    };
  }
  if (exitOnWarning)
    process.on('warning', () => process.exit(43));
  if (disconnectOnSIGHUP)
    launchOptions.handleSIGHUP = false;

  const playwright = await import('../client/index.js');
  const browserType = playwright[browserTypeName];

  if (startStopAndRunHttp) {
    const browser = await browserType.launch(launchOptions);
    await browser.close();
    console.log('(wsEndpoint=>none)');
    console.log('(closed=>success)');
    http.createServer(() => {}).listen();
    return;
  }

  const browserServer = await browserType.launchServer(launchOptions);
  if (disconnectOnSIGHUP)
    process.on('SIGHUP', () => browserServer._disconnectForTest?.());

  let stopExitWatch = false;
  if (exitOnFile) {
    (async function waitForFileAndExit() {
      while (!stopExitWatch) {
        if (fs.existsSync(exitOnFile)) break;
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 100);
          timer.unref?.();
        });
      }
      if (!stopExitWatch) process.exit(42);
    })();
  }

  browserServer.on('close', (exitCode, signal) => {
    stopExitWatch = true;
    console.log(`(exitCode=>${exitCode})`);
    console.log(`(signal=>${signal})`);
  });
  console.log(`(tempDir=>${browserServer._userDataDirForTest})`);
  console.log(`(pid=>${browserServer.process().pid})`);
  console.log(`(wsEndpoint=>${browserServer.wsEndpoint()})`);
}

async function runCliServerWorker(rawOptions) {
  const options = JSON.parse(rawOptions || '{}');
  const playwright = await import('../client/index.js');
  const server = await playwright.chromium.launchServer({
    allowedHosts: options.allowedHosts,
    artifactsDir: options.artifactsDir,
    handleSIGINT: true,
    handleSIGTERM: true,
    handleSIGHUP: true,
  });
  console.log(`Listening on ${server.wsEndpoint()}`);
}

if (process.argv[1] === WORKER_PATH) {
  const mode = process.argv[2];
  const rawOptions = process.argv[3];
  process.on('uncaughtException', error => console.log(error));
  process.on('unhandledRejection', reason => console.log(reason));

  if (mode === '--run-server') await runCliServerWorker(rawOptions);
  else if (mode === '--launch-server') {
    const parsed = JSON.parse(rawOptions);
    if (cluster.isWorker || !parsed.inCluster) {
      runLaunchServerWorker(rawOptions);
    } else {
      cluster.fork();
      cluster.on('exit', () => process.exit(0));
    }
  }
}
