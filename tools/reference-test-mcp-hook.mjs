// Preloaded into the native runner's spec hosts for one test-mcp run. It only
// acts inside client/spec-host.mjs when the run host supplied a private socket.
// It pauses before test fixture teardown, so the test's page stays usable.
import { mkdirSync } from 'node:fs';
import { connect } from 'node:net';
import { resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { commonNames } from './reference-test-mcp-cjs.mjs';

const socketPath = process.env.BLOOD_TEST_MCP_SOCKET;
const pauseMode = process.env.BLOOD_TEST_MCP_PAUSE;

if (socketPath && process.argv[1]?.endsWith('/client/spec-host.mjs')) await install();

async function install() {
  // Registered first, so the spec host's loader delegates to it.
  commonNames();
  const [{FixtureRunner}, engines, {attemptDirectory}, {browserSession}] = await Promise.all([
    import('../client/fixtures.js'), import('../client/index.js'),
    import('../client/test-artifacts.js'), import('./reference-test-mcp-browser.mjs'),
  ]);
  const session = browserSession();

  for (const engine of ['chromium', 'firefox', 'webkit']) {
    const launch = engines[engine].launch;
    engines[engine].launch = async (...args) => {
      const browser = await launch.apply(engines[engine], args);
      const newContext = browser.newContext;
      browser.newContext = async (...options) => {
        const context = await newContext.apply(browser, options);
        session.watch(context);
        return context;
      };
      return browser;
    };
  }

  // The configured project uses the pinned runner's artifact directory names.
  const setup = FixtureRunner.prototype.setupTestAuto;
  FixtureRunner.prototype.setupTestAuto = function(pool, info, ...rest) {
    if (info?.project?.outputDir && info.project.testDir && !info._testMcpPaths) {
      // The spec host prefixes titlePath with the file. The runner's names do not.
      const directory = attemptDirectory({titlePath:info.titlePath.slice(1), retry:info.retry,
        repeatEachIndex:info.repeatEachIndex}, info.project, info.file);
      let created = false;
      Object.defineProperty(info, '_testMcpPaths', {value:true});
      info.outputPath = (...segments) => {
        const path = resolve(directory, ...segments);
        if (path !== directory && !path.startsWith(directory + sep))
          throw Error('The outputPath is not allowed outside of the parent directory: ' + segments.join(sep));
        if (!created) { mkdirSync(directory, {recursive:true}); created = true; }
        return path;
      };
    }
    return setup.call(this, pool, info, ...rest);
  };

  const teardown = FixtureRunner.prototype.teardownScope;
  FixtureRunner.prototype.teardownScope = async function(scope, info, ...rest) {
    if (scope === 'test' && info?.fn && !info._testMcpPaused &&
        (pauseMode === 'end' || (pauseMode === 'error' && info.errors.length))) {
      Object.defineProperty(info, '_testMcpPaused', {value:true});
      try { await pause(session, info); }
      catch (error) { process.stderr.write('test-mcp pause failed: ' + error.stack + '\n'); }
    }
    return teardown.call(this, scope, info, ...rest);
  };
}

async function pause(session, info) {
  const socket = connect(socketPath);
  await new Promise((ok, fail) => socket.once('connect', ok).once('error', fail));
  const send = message => socket.write(JSON.stringify(message) + '\n');
  try {
    send({type:'paused', message:await session.pausedMessage(info)});
    for await (const line of createInterface({input:socket, crlfDelay:Infinity})) {
      const message = JSON.parse(line);
      if (message.type === 'resume') break;
      const result = await session.call(message.name, message.args ?? {});
      send({type:'result', id:message.id, result});
    }
  } finally { socket.destroy(); }
}
