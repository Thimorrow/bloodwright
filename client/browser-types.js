import { scopeRoot } from './scope-state.js';
import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A conformance worker may own extra browsers launched by the spec itself.
// Do not retain browser objects in applications using the library directly.
export const fixtureBrowsers = process.env.BLOOD_UPSTREAM_REFERENCE === '1' ? new Set() : null;

function isExecutableFile(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function findExecutable(command) {
  const candidates = command.includes('/') ? [resolve(command)] :
    (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map(directory => resolve(directory, command));
  return candidates.find(isExecutableFile);
}

const PINNED_REVISIONS = {
  chromium_headless_shell: 1260,
  chromium: 1260,
  firefox: 1589,
  webkit: 2413,
};

export const BLOOD_BROWSER_VERSION = '0.1.12';

function browserCacheRoots(repoBrowserDir = fileURLToPath(new URL('../.reference/browsers', import.meta.url))) {
  const mac = process.platform === 'darwin';
  const home = process.env.HOME !== undefined ? process.env.HOME : homedir();
  const osCache = mac
    ? (home ? join(home, 'Library', 'Caches', 'ms-playwright') : '')
    : (process.env.XDG_CACHE_HOME
      ? join(process.env.XDG_CACHE_HOME, 'ms-playwright')
      : (home ? join(home, '.cache', 'ms-playwright') : ''));
  const raw = [
    process.env.PW_BROWSER_DIR || '',
    process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0'
      ? process.env.PLAYWRIGHT_BROWSERS_PATH
      : '',
    repoBrowserDir || '',
    osCache,
  ];
  const seen = new Set();
  const roots = [];
  for (const entry of raw) {
    if (!entry) continue;
    const resolved = resolve(entry);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    roots.push(resolved);
  }
  return roots;
}

function headlessShellCandidates() {
  const arm = process.arch === 'arm64';
  if (process.platform === 'darwin') {
    // Apple Silicon macOS can also execute x64 builds under Rosetta.
    const plats = arm ? ['mac-arm64', 'mac-x64'] : ['mac-x64'];
    return [
      ...plats.map(p => `chrome-headless-shell-${p}/chrome-headless-shell`),
      ...plats.map(p => `chrome-${p}/headless_shell`),
    ];
  }
  if (process.platform === 'linux') {
    const plats = arm ? ['linux-arm64'] : ['linux64'];
    return [
      ...plats.map(p => `chrome-headless-shell-${p}/chrome-headless-shell`),
      ...plats.map(p => `chrome-${p}/headless_shell`),
      'chrome-linux/headless_shell',
    ];
  }
  return [];
}

function fullChromiumCandidates() {
  const arm = process.arch === 'arm64';
  if (process.platform === 'darwin') {
    const plats = arm ? ['mac-arm64', 'mac-x64'] : ['mac-x64'];
    return plats.map(p => `chrome-${p}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`);
  }
  if (process.platform === 'linux') {
    const plats = arm ? ['linux-arm64', 'linux'] : ['linux64', 'linux'];
    return plats.map(p => `chrome-${p}/chrome`);
  }
  return [];
}

function firefoxCandidates() {
  if (process.platform === 'darwin') return ['firefox/Nightly.app/Contents/MacOS/firefox'];
  if (process.platform === 'linux') return ['firefox/firefox'];
  return [];
}

function findInDir(dir, candidates) {
  for (const rel of candidates) {
    const exe = join(dir, rel);
    if (isExecutableFile(exe)) return exe;
  }
  return undefined;
}

function findRevisionExecutable(roots, prefix, pinnedRevision, candidates) {
  // Phase A: prefer the pinned revision across all roots first.
  const pinnedDir = `${prefix}-${pinnedRevision}`;
  for (const root of roots) {
    const hit = findInDir(join(root, pinnedDir), candidates);
    if (hit) return hit;
  }
  // Phase B: fall back to the highest numeric revision in the first matching root.
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  for (const root of roots) {
    let entries;
    try { entries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    const matches = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const match = pattern.exec(entry.name);
      if (!match) continue;
      matches.push({ name: entry.name, revision: BigInt(match[1]) });
    }
    matches.sort((a, b) => (b.revision > a.revision ? 1 : b.revision < a.revision ? -1 : 0));
    for (const match of matches) {
      const hit = findInDir(join(root, match.name), candidates);
      if (hit) return hit;
    }
  }
  return undefined;
}

// The headless shell cannot open windows. Playwright downloads the full
// Chromium build of the same revision separately.
function headedChromium(repoBrowserDir) {
  const configured = process.env.CHROMIUM_HEADED ||
    process.env.BLOOD_CHROMIUM_FULL ||
    (/(?:headless[-_]shell)/.test(process.env.CHROMIUM || 'headless_shell') ? undefined : process.env.CHROMIUM);
  if (configured) return findExecutable(configured) ?? configured;
  const path = findRevisionExecutable(browserCacheRoots(repoBrowserDir), 'chromium', PINNED_REVISIONS.chromium, fullChromiumCandidates());
  if (!path) throw Error('Headed mode requires the full Chromium build of Playwright 1.66.1. Run ./pw install --headed or set CHROMIUM_HEADED.');
  return path;
}

export function _browserExecutablePathForTest(engine, headed = false, { repoBrowserDir } = {}) {
  if (engine === 'blood') {
    const installed = () => browserCacheRoots(repoBrowserDir)
      .map(root => join(root, 'blood-browser-' + BLOOD_BROWSER_VERSION, 'blood-browser')).find(isExecutableFile);
    const command = process.env.BLOOD_BROWSER || installed() || 'blood-browser';
    return findExecutable(command) ?? command;
  }
  if (headed && engine === 'chromium') return headedChromium(repoBrowserDir);

  const configured = process.env[engine.toUpperCase()];
  if (configured) return findExecutable(configured) ?? configured;
  const roots = browserCacheRoots(repoBrowserDir);
  if (engine === 'chromium') {
    return findRevisionExecutable(roots, 'chromium_headless_shell', PINNED_REVISIONS.chromium_headless_shell, headlessShellCandidates())
      ?? findRevisionExecutable(roots, 'chromium', PINNED_REVISIONS.chromium, fullChromiumCandidates())
      ?? findExecutable('chromium')
      ?? '';
  }
  if (engine === 'firefox') {
    return findRevisionExecutable(roots, 'firefox', PINNED_REVISIONS.firefox, firefoxCandidates()) ?? '';
  }
  if (engine === 'webkit') {
    return findRevisionExecutable(roots, 'webkit', PINNED_REVISIONS.webkit, ['pw_run.sh']) ?? '';
  }
  return '';
}

export function browserExecutablePath(engine, headed = false) {
  return _browserExecutablePathForTest(engine, headed);
}

export function createInstrumentation() {
  const listeners = [];
  return new Proxy({}, {
    get(obj, prop) {
      if (typeof prop !== 'string') return obj[prop];
      if (prop === '_hasListener') return method => listeners.some(listener => typeof listener[method] === 'function');
      if (prop === 'addListener') return listener => { listeners.push(listener); };
      if (prop === 'removeListener') return listener => {
        const index = listeners.indexOf(listener);
        if (index !== -1) listeners.splice(index, 1);
      };
      if (prop === 'removeAllListeners') return () => { listeners.length = 0; };
      if (prop.startsWith('run')) {
        return async (...params) => {
          for (const listener of [...listeners])
            await listener[prop]?.(...params);
        };
      }
      if (prop.startsWith('on')) {
        return (...params) => {
          for (const listener of [...listeners])
            listener[prop]?.(...params);
        };
      }
      return obj[prop];
    },
  });
}

let indexModule;
let registeredImpl;
const loadIndex = () => (indexModule ??= import('./index.js'));

export function _registerBrowserImpl(fn) {
  registeredImpl = fn;
}

function callWithEnv(fn) {
  const snapshot = { ...process.env };
  return loadIndex().then(mod => {
    const saved = process.env;
    try {
      process.env = snapshot;
      return fn(mod._browserTypeImpl);
    } finally {
      process.env = saved;
    }
  });
}

function lazyBrowserType(engine) {
  const type = {
    name: () => engine,
    executablePath: () => browserExecutablePath(engine),
    launch(options = {}) {
      if (registeredImpl) return registeredImpl(type, engine).launch(options);
      return callWithEnv(impl => impl(type, engine).launch(options));
    },
    launchPersistentContext(userDataDir, options) {
      if (registeredImpl) return registeredImpl(type, engine).launchPersistentContext(userDataDir, options);
      return callWithEnv(impl => impl(type, engine).launchPersistentContext(userDataDir, options));
    },
    connectOverCDP(endpoint, options) {
      if (registeredImpl) return registeredImpl(type, engine).connectOverCDP(endpoint, options);
      return callWithEnv(impl => impl(type, engine).connectOverCDP(endpoint, options));
    },
    connect(endpoint, options) {
      if (registeredImpl) return registeredImpl(type, engine).connect(endpoint, options);
      return callWithEnv(impl => impl(type, engine).connect(endpoint, options));
    },
    launchServer(options) {
      if (registeredImpl) return registeredImpl(type, engine).launchServer(options);
      return callWithEnv(impl => impl(type, engine).launchServer(options));
    },
  };
  if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
    type._playwright = { _defaultLaunchOptions: { headless: process.env.BLOOD_UPSTREAM_HEADED !== '1' } };
    type.defaultArgs = () => [];
  }
  type._instrumentation = createInstrumentation();
  return type;
}

export const blood = lazyBrowserType('blood');
export const chromium = lazyBrowserType('chromium');
export const firefox = lazyBrowserType('firefox');
export const webkit = lazyBrowserType('webkit');

// Only the three standard engines are registered on the Playwright fixture
// root. A live Blood browser contributes its own type while it is attached.
const types = [chromium, firefox, webkit];
export const driverScope = fixtureBrowsers && scopeRoot(types, fixtureBrowsers, true);
if (fixtureBrowsers) {
  const root = scopeRoot(types, fixtureBrowsers, false);
  for (const type of [...types, blood]) type._connection = {_rootObject:root};
}

let apiModule;
export const request = {
  async newContext(options = {}) {
    apiModule ??= import('./api.js');
    return (await apiModule).request.newContext(options);
  },
};

let androidModule;
let androidTimeout;
async function loadAndroid() {
  androidModule ??= import('./android.js').then(({ _android }) => {
    if (androidTimeout !== undefined) _android.setDefaultTimeout(androidTimeout);
    return _android;
  });
  return androidModule;
}
export const _android = {
  setDefaultTimeout(value) {
    if (!Number.isInteger(value) || value < 0 || value > 2147483647)
      throw RangeError('Invalid Android timeout');
    androidTimeout = value;
    androidModule?.then(target => target.setDefaultTimeout(value));
  },
  async devices(options) { return (await loadAndroid()).devices(options); },
  async launchServer(options) { return (await loadAndroid()).launchServer(options); },
  async connect(url, options) { return (await loadAndroid()).connect(url, options); },
};
