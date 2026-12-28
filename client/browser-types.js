import { scopeRoot } from './scope-state.js';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A conformance worker may own extra browsers launched by the spec itself.
// Do not retain browser objects in applications using the library directly.
export const fixtureBrowsers = process.env.BLOOD_UPSTREAM_REFERENCE === '1' ? new Set() : null;

export function findExecutable(command) {
  const candidates = command.includes('/') ? [resolve(command)] :
    (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map(directory => resolve(directory, command));
  return candidates.find(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

// The headless shell cannot open windows. Playwright downloads the full
// Chromium build of the same revision separately.
function headedChromium() {
  const configured = process.env.CHROMIUM_HEADED ??
    (/(?:headless[-_]shell)/.test(process.env.CHROMIUM ?? 'headless_shell') ? undefined : process.env.CHROMIUM);
  if (configured) return findExecutable(configured) ?? configured;
  const [folder, name] = process.platform === 'darwin' ?
    [process.arch === 'arm64' ? 'chrome-mac-arm64' : 'chrome-mac-x64', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'] :
    [process.arch === 'arm64' ? 'chrome-linux-arm64' : 'chrome-linux64', 'chrome'];
  const path = findExecutable(fileURLToPath(new URL('../.reference/browsers/chromium-1260/' + folder + '/' + name, import.meta.url)));
  if (!path) throw Error('Headed mode requires the full Chromium build of Playwright 1.66.1. Run ./pw install --headed or set CHROMIUM_HEADED.');
  return path;
}

export function browserExecutablePath(engine, headed = false) {
  if (engine === 'blood') {
    const command = process.env.BLOOD_BROWSER || 'blood-browser';
    return findExecutable(command) ?? command;
  }
  if (headed && engine === 'chromium') return headedChromium();

  const configured = process.env[engine.toUpperCase()];
  if (configured) return findExecutable(configured) ?? configured;
  const mac = process.platform === 'darwin';
  const arm = process.arch === 'arm64';
  const platform = mac ? (arm ? 'mac-arm64' : 'mac-x64') : (arm ? 'linux-arm64' : 'linux64');
  const binary = {
    chromium: `chromium_headless_shell-1260/chrome-headless-shell-${platform}/chrome-headless-shell`,
    firefox: 'firefox-1589/firefox/' + (mac ? 'Nightly.app/Contents/MacOS/firefox' : 'firefox'),
    webkit: 'webkit-2413/pw_run.sh',
  }[engine];
  const local = fileURLToPath(new URL('../.reference/browsers/' + binary, import.meta.url));
  return findExecutable(local) ?? (engine === 'chromium' ? findExecutable('chromium') : undefined) ?? '';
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
