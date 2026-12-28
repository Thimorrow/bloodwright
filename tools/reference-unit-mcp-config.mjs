// Data-only config resolution for the pinned unit suite. Never use this to
// launch a browser. The live MCP adapter enforces its own file and sandbox policy.
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test as base } from '../client/test.js';
import { devices } from '../client/third_party/device-descriptors.js';
import { isIni, parseIni } from './reference-mcp-ini.mjs';

export { expect } from '../client/test.js';
// Match the upstream fixture's default option for channel-independent tests.
export const test = base.extend({mcpBrowser:['chrome', {option:true}]});

function decorateMCPCommand(command) {
  return command.option('--browser <name>').option('--sandbox').option('--no-sandbox')
    .option('--tab-group').option('--no-tab-group').option('--config <file>')
    .option('--mobile').option('--device <name>').option('--headless')
    .option('--isolated').option('--user-data-dir <path>').option('--output-dir <path>')
    .option('--timeout-action <ms>', '', Number).option('--timeout-navigation <ms>', '', Number)
    .option('--idle-timeout <ms>', '', Number);
}

function isSystemDirectory(path) {
  const absolute = resolve(path);
  if (process.platform !== 'win32') return absolute === '/';
  const system = resolve(process.env.SystemRoot || 'C:\\Windows').toLowerCase();
  return absolute.toLowerCase() === system || absolute.toLowerCase().startsWith(system + sep);
}

const directories = new WeakMap();
function outputDir(options) {
  const {config, cwd} = options;
  if (config.outputDir) return resolve(config.outputDir);
  const name = config.skillMode ? '.playwright-cli' : '.playwright-mcp';
  const cached = directories.get(options);
  if (cached?.cwd === cwd) return join(cached.base, name);
  let base = tmpdir();
  if (!isSystemDirectory(cwd)) {
    try {
      if (process.platform === 'win32') {
        const probe = join(cwd, '.write-' + randomUUID());
        fs.writeFileSync(probe, '', {flag:'wx'});
        fs.unlinkSync(probe);
      } else {
        fs.accessSync(cwd, fs.constants.W_OK);
      }
      base = cwd;
    } catch { /* Fall back to the temporary directory. */ }
  }
  directories.set(options, {cwd, base});
  return join(base, name);
}

function resolvePaths(base, object, ...keys) {
  for (const key of keys)
    if (typeof object?.[key] === 'string') object[key] = resolve(base, object[key]);
}

async function readConfig(file) {
  if (!file) return {};
  const configFile = await fs.promises.realpath(file);
  const data = (await fs.promises.readFile(configFile, 'utf8')).replace(/^\uFEFF/, '');
  const config = isIni(data, configFile) ? parseIni(data) : JSON.parse(data);
  const base = dirname(configFile);
  const browser = config.browser;
  const context = browser?.contextOptions;
  resolvePaths(base, config, 'outputDir');
  resolvePaths(base, browser, 'userDataDir');
  resolvePaths(base, browser?.launchOptions, 'executablePath', 'tracesDir', 'downloadsPath', 'artifactsDir');
  resolvePaths(base, context, 'storageState');
  resolvePaths(base, context?.recordHar, 'path');
  resolvePaths(base, context?.recordVideo, 'dir');
  for (const cert of context?.clientCertificates ?? []) resolvePaths(base, cert, 'certPath', 'keyPath', 'pfxPath');
  return {...config, configFile};
}

function emulation(name, mobile, browserName) {
  if (mobile && name) throw Error('Cannot use --mobile together with --device');
  if (mobile && browserName === 'firefox') throw Error('--mobile is not supported with the Firefox browser.');
  if (mobile) name = browserName === 'webkit' ? 'iPhone 17' : 'Pixel 10';
  if (!name) return {};
  if (!Object.hasOwn(devices, name)) throw Error('Unknown device "' + name + '"');
  const {defaultBrowserType, ...options} = structuredClone(devices[name]);
  return options;
}

function headers(value) {
  return Object.fromEntries(value.split(/\r?\n/).filter(Boolean).map(line => {
    const colon = line.indexOf(':');
    if (colon <= 0) throw Error('Invalid CDP header');
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  }));
}

async function resolveOptions(options, env, cli) {
  const globalFile = cli && env.PWTEST_CLI_GLOBAL_CONFIG && join(env.PWTEST_CLI_GLOBAL_CONFIG, '.playwright', 'cli.config.json');
  const config = await readConfig(options.config ?? env.PLAYWRIGHT_MCP_CONFIG ??
    (globalFile && fs.existsSync(globalFile) ? globalFile : undefined));
  const browser = config.browser ??= {};
  const launch = browser.launchOptions ??= {};
  const selected = options.browser ?? env.PLAYWRIGHT_MCP_BROWSER ?? (browser.browserName ? undefined : launch.channel ?? 'chrome');
  if (selected) {
    if (selected === 'firefox' || selected === 'webkit') {
      browser.browserName = selected;
      delete launch.channel;
    } else {
      browser.browserName = 'chromium';
      launch.channel = selected === 'chromium' ? 'chrome-for-testing' : selected;
    }
  }
  if (browser.browserName === 'chromium') {
    const bundled = !launch.channel || launch.channel === 'chrome-for-testing';
    launch.chromiumSandbox = options.sandbox ?? launch.chromiumSandbox ?? !(bundled && process.platform === 'linux');
  } else {
    delete launch.chromiumSandbox;
  }
  launch.headless = options.headless ?? (options.headed === undefined ? launch.headless : !options.headed)
    ?? (cli || (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY));
  const mobile = options.mobile ?? ['1', 'true'].includes(env.PLAYWRIGHT_MCP_MOBILE);
  const context = browser.contextOptions = {...browser.contextOptions,
    ...emulation(options.device ?? env.PLAYWRIGHT_MCP_DEVICE, mobile, browser.browserName)};
  if (options.viewportSize !== undefined) context.viewport = options.viewportSize;
  if (context.viewport === undefined) context.viewport = launch.headless ? {width:1280, height:720} : null;
  if (options.userAgent !== undefined) context.userAgent = options.userAgent;

  const paths = [
    [config, 'outputDir', options.outputDir ?? env.PLAYWRIGHT_MCP_OUTPUT_DIR],
    [browser, 'userDataDir', options.profile ?? options.userDataDir ?? env.PLAYWRIGHT_MCP_USER_DATA_DIR],
    [launch, 'executablePath', options.executablePath ?? env.PLAYWRIGHT_MCP_EXECUTABLE_PATH],
    [context, 'storageState', options.storageState ?? env.PLAYWRIGHT_MCP_STORAGE_STATE],
  ];
  for (const [target, key, value] of paths) if (value !== undefined) target[key] = resolve(value);
  if (config.outputDir && isSystemDirectory(config.outputDir)) throw Error('--output-dir cannot point to a system directory');
  if (env.PLAYWRIGHT_MCP_CDP_HEADERS) browser.cdpHeaders = headers(env.PLAYWRIGHT_MCP_CDP_HEADERS);
  if (options.cdpHeaders) browser.cdpHeaders = options.cdpHeaders;
  if (env.PLAYWRIGHT_MCP_NO_TAB_GROUP !== undefined) config.tabGroup = !['1', 'true'].includes(env.PLAYWRIGHT_MCP_NO_TAB_GROUP);
  if (options.tabGroup !== undefined) config.tabGroup = options.tabGroup;
  config.timeouts = {action:5000, navigation:60000, expect:5000, ...config.timeouts};
  for (const [key, value] of [
    ['action', options.timeoutAction ?? env.PLAYWRIGHT_MCP_TIMEOUT_ACTION],
    ['navigation', options.timeoutNavigation ?? env.PLAYWRIGHT_MCP_TIMEOUT_NAVIGATION],
    ['idle', options.idleTimeout ?? env.PLAYWRIGHT_MCP_IDLE_TIMEOUT],
  ]) {
    if (value !== undefined) config.timeouts[key] = Number(value);
  }
  if (options.isolated !== undefined) browser.isolated = options.isolated;
  if (browser.isolated && browser.userDataDir) throw Error('Browser userDataDir is not supported in isolated mode.');
  return config;
}

async function resolveCLIConfigForCLI(profilesDir, session, options, env) {
  const config = await resolveOptions(options, env, true);
  const {browser} = config;
  config.skillMode = true;
  config.snapshot = {...config.snapshot, mode:'full'};
  config.extension = options.extension ?? config.extension;
  const remote = options.endpoint || options.attach || browser.remoteEndpoint || browser.cdpEndpoint;
  browser.isolated ??= !(browser.userDataDir || options.persistent || remote || config.extension);
  if (!browser.isolated && !browser.userDataDir && !remote && !config.extension)
    browser.userDataDir = resolve(profilesDir, 'ud-' + session + '-' + (browser.launchOptions.channel ?? browser.browserName));
  return config;
}

export const tools = {decorateMCPCommand, isSystemDirectory, outputDir, resolveCLIConfigForCLI,
  resolveCLIConfigForMCP:(options, env) => resolveOptions(options, env, false)};
