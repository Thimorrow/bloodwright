import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { findExecutable } from './browser-types.js';

let early, stopping;
// The driver only opens the browser for a command. It keeps the version for later.
export const EARLY_REQUEST = 'early';

// The driver's own variables never come from the surrounding process.
export function driverEnvironment(engine) {
  const env = { ...process.env, BLOOD_DRIVER_MODE: '1', BLOOD_ENGINE: engine };
  for (const name of ['BLOOD_CLICK_BINDING', 'BLOOD_REFERENCE_PROXY_PORT', 'BLOOD_FIREFOX_PREFS', 'BLOOD_BROWSER_SETUP']) delete env[name];
  if (engine === 'chromium' && env.BLOOD_CLICK_ACK === '1')
    env.BLOOD_CLICK_BINDING = '__bwClick_' + randomUUID().replaceAll('-', '');
  return env;
}

export const spawnDriver = (driver, args, env, stderr, cwd) => spawn(driver, args, { env, cwd, stdio: ['pipe', 'pipe', stderr], keepStdio: true });

// Start the driver of the default headless Chromium. Whoever launches a browser
// in the same environment gets it, otherwise it stops again.
export function startEarly() {
  if (process.platform === 'win32' || !process.env.CHROMIUM || process.env.BLOOD_INLINE_PROJECT ||
      process.env.BLOOD_UPSTREAM_REFERENCE || process.env.PW_TEST_CONNECT_WS_ENDPOINT || process.env.SELENIUM_REMOTE_URL) return;
  const env = driverEnvironment('chromium');
  // driver.js passes on the same path.
  env.CHROMIUM = findExecutable(env.CHROMIUM) ?? env.CHROMIUM;
  let cwd = process.cwd();
  if (env.BLOOD_TEST_PROJECT) {
    let project;
    try { project = JSON.parse(readFileSync(env.BLOOD_TEST_PROJECT, 'utf8')); } catch { return; }
    const { launchOptions = {}, channel, headless } = project.use ?? {};
    if (channel || headless === false || Object.keys(launchOptions).length) return;
    cwd = project.cwd;
  }
  // spec-worker.mjs changes its environment in the same way.
  if (env.BLOOD_NODE_OPTIONS) env.NODE_OPTIONS = env.BLOOD_NODE_OPTIONS;
  for (const name of ['NODE_COMPILE_CACHE', 'BLOOD_SUITE_PLAN', 'BLOOD_TEST_PROJECT', 'BLOOD_NODE_OPTIONS', 'BLOOD_PRELAUNCH']) delete env[name];
  const driver = env.BLOOD_DRIVER || './form-test';
  const child = spawnDriver(driver, [], env, 'pipe', cwd);
  early = { driver, env, cwd, child };
  child.on('error', () => { early = undefined; });
  child.once('close', () => { if (early?.child === child) early = undefined; });
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify({ id: EARLY_REQUEST, method: 'browser.version' }) + '\n');
  // A process that ends without stopEarly() closes the driver's input.
  for (const handle of [child, ...child.stdio]) handle?.unref();
}

const comparable = ({ BLOOD_CLICK_BINDING, ...env }) => JSON.stringify(Object.entries(env).sort(([a], [b]) => a < b ? -1 : 1));

export function takeEarly(driver, env) {
  const { child, ...started } = early ?? {};
  early = undefined;
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (driver !== started.driver || process.cwd() !== started.cwd || comparable(env) !== comparable(started.env)) {
    stop(child);
    return;
  }
  for (const handle of [child, ...child.stdio]) handle.ref();
  return child;
}

function stop(child) {
  stopping = new Promise(resolve => { child.ref(); child.once('exit', resolve).once('error', resolve); });
  // A full pipe would keep it from ending.
  child.stdout.resume();
  child.stderr?.resume();
  child.stdin.end();
}

// Nobody asked for the browser. Its profile must be gone before the worker is.
export async function stopEarly() {
  const { child } = early ?? {};
  early = undefined;
  if (child?.pid && child.exitCode === null && child.signalCode === null) stop(child);
  await stopping;
}
