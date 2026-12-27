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

export function browserExecutablePath(engine) {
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
  };
  return type;
}

export const chromium = lazyBrowserType('chromium');
export const firefox = lazyBrowserType('firefox');
export const webkit = lazyBrowserType('webkit');

let apiModule;
export const request = {
  async newContext(options = {}) {
    apiModule ??= import('./api.js');
    return (await apiModule).request.newContext(options);
  },
};
