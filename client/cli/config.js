// Merge defaults, the global file, the project file, environment and options.
import { existsSync, readFileSync } from 'node:fs';
import { devices } from '../third_party/device-descriptors.js';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function merge(base, extra) {
  const result = {...base};
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined || key === '__proto__') continue;
    result[key] = isObject(value) && isObject(result[key]) ? merge(result[key], value) : value;
  }
  return result;
}
// Dotted keys, one per line: browser.isolated=false
function parseIni(text) {
  const config = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([^#;=\s][^=]*?)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const keys = match[1].split('.');
    if (keys.includes('__proto__') || keys.includes('constructor')) throw Error('Invalid configuration key: ' + match[1]);
    let value = match[2];
    try { value = JSON.parse(value); } catch {}
    let target = config;
    for (const key of keys.slice(0, -1)) target = isObject(target[key]) ? target[key] : (target[key] = {});
    target[keys.at(-1)] = value;
  }
  return config;
}
function load(file) {
  const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const config = file.endsWith('.ini') ? parseIni(text) : JSON.parse(text);
  if (!isObject(config)) throw Error('Expected an object in ' + file);
  const base = dirname(file);
  if (config.outputDir) config.outputDir = resolve(base, config.outputDir);
  if (config.browser?.userDataDir) config.browser.userDataDir = resolve(base, config.browser.userDataDir);
  return config;
}
function number(name) {
  const value = process.env[name];
  if (!value) return undefined;
  if (!(Number(value) >= 0)) throw Error(`${name} must be a number of milliseconds`);
  return Number(value);
}

export function resolveConfig({cwd, workspace, options}) {
  const root = workspace ?? cwd;
  let config = {
    outputDir:resolve(root, '.playwright-cli'),
    browser:{browserName:'chromium', isolated:true, launchOptions:{headless:true}, contextOptions:{viewport:{width:1280, height:720}}},
    timeouts:{action:5000, navigation:60000, idle:3600000},
  };
  const global = resolve(process.env.PWTEST_CLI_GLOBAL_CONFIG || homedir(), '.playwright', 'cli.config.json');
  const project = options.config ? resolve(cwd, options.config) : resolve(root, '.playwright', 'cli.config.json');
  if (existsSync(global)) config = merge(config, load(global));
  if (project !== global && (options.config || existsSync(project))) config = merge(config, load(project));
  const env = process.env;
  config = merge(config, {
    browser:{browserName:options.browser || env.PLAYWRIGHT_MCP_BROWSER || undefined, launchOptions:{
      headless:options.headed ? false : env.PLAYWRIGHT_MCP_HEADLESS === 'false' ? false : undefined,
      executablePath:env.PLAYWRIGHT_MCP_EXECUTABLE_PATH || undefined,
    }},
    timeouts:{action:number('PLAYWRIGHT_MCP_TIMEOUT_ACTION'), navigation:number('PLAYWRIGHT_MCP_TIMEOUT_NAVIGATION'), idle:options['idle-timeout']},
  });
  const {browser} = config;
  const chrome = browser.browserName === 'chrome';
  if (chrome) {
    browser.browserName = 'chromium';
    browser.launchOptions.executablePath ??= env.CHROME_PATH || ({
      darwin:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      linux:'/opt/google/chrome/chrome',
    })[process.platform];
    if (!browser.launchOptions.executablePath || !existsSync(browser.launchOptions.executablePath))
      throw Error('Chrome not found. Set CHROME_PATH to its executable.');
  }
  if (options.device !== undefined || options.mobile) {
    const name = options.device ?? (browser.browserName === 'webkit' ? 'iPhone 15' : 'Pixel 10');
    if (!Object.hasOwn(devices, name)) throw Error('Unknown device: ' + name);
    const {defaultBrowserType, ...emulation} = devices[name];
    browser.contextOptions = {...browser.contextOptions, ...emulation};
  }
  if (!['chromium', 'firefox', 'webkit', 'blood'].includes(browser.browserName))
    throw Error(`Browser "${browser.browserName}" is not supported. Use chromium, firefox, webkit or blood.`);
  // Report missing driver features instead of silently using a different mode.
  if (!browser.launchOptions.headless && !options.cdp?.startsWith('extension://')) throw Error('Headed mode is not supported by Playwright in Blood yet.');
  if (options.profile !== undefined) browser.userDataDir = resolve(cwd, options.profile);
  if (options.persistent || browser.userDataDir) browser.isolated = false;
  if (!browser.isolated && browser.browserName !== 'chromium')
    throw Error('Persistent profiles are only supported in Chromium.');
  browser.launchOptions.channel = chrome ? 'chrome' : browser.browserName === 'chromium' ? 'chrome-for-testing' : undefined;
  if (browser.launchOptions.executablePath && browser.browserName === 'chromium' &&
      /chromium-\d+/.test(browser.launchOptions.executablePath) && !existsSync(browser.launchOptions.executablePath) &&
      env.CHROMIUM && existsSync(env.CHROMIUM)) {
    browser.launchOptions.executablePath = env.CHROMIUM;
  }
  browser.launchOptions.executablePath ??= env[browser.browserName === 'blood' ? 'BLOOD_BROWSER' : browser.browserName.toUpperCase()];
  return config;
}
