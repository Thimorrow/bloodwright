import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { attachView } from './android-webview.js';
import { normalizeProxySettings } from './proxy.js';
import { TimeoutError } from './errors.js';

const active = new Set();
const file = '/data/local/tmp/chrome-command-line';
const pkg = 'com.android.chrome';
const contextKeys = new Set(['baseURL', 'colorScheme', 'geolocation', 'permissions', 'ignoreHTTPSErrors',
  'recordHar', 'locale', 'timezoneId', 'extraHTTPHeaders', 'userAgent', 'strictSelectors', 'offline']);

export function androidLaunchOptions({args = [], proxy, ...context} = {}) {
  const settings = normalizeProxySettings(proxy);
  if (!Array.isArray(args)) throw TypeError('Expected Android browser arguments');
  for (const key of Object.keys(context)) {
    if (!contextKeys.has(key)) throw Error('Unsupported Android context option: ' + key);
  }
  for (const arg of args) {
    const match = typeof arg === 'string' && /^--user-agent=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))$/.exec(arg);
    if (!match) throw Error('Unsupported Android Chrome argument');
    context.userAgent = match[1] ?? match[2] ?? match[3];
  }
  const flags = ['_', '--disable-fre', '--no-default-browser-check'];
  if (settings) {
    const url = new URL(settings.server);
    if (!['http:', 'https:'].includes(url.protocol) || settings.username || settings.password || settings.bypass)
      throw Error('Android Chrome requires a plain HTTP(S) proxy without credentials or bypass rules');
    flags.push('--proxy-server=' + url.origin);
  }
  return {flags, context};
}

// The emulator is explicitly selected by the caller. Do not replace an
// existing command line or take ownership of an already running Chrome.
export async function launchAndroidBrowser(adb, chromium, device, options, owned, signal) {
  const {flags, context} = androidLaunchOptions(options);
  const serial = device.serial();
  if (active.has(serial)) throw Error('Android Chrome is already in use');
  const id = randomUUID().replaceAll('-', '');
  const name = process.env.BLOOD_UPSTREAM_REFERENCE === '1' ? 'webview_devtools_remote_playwright_test' :
    'webview_devtools_remote_bw_' + id;
  active.add(serial);
  const temp = file + '.' + id;
  const end = device._timeout ? performance.now() + device._timeout : Infinity;
  function remaining() {
    signal.throwIfAborted();
    if (performance.now() >= end) throw new TimeoutError('androidDevice.launchBrowser: Timeout exceeded');
    return end === Infinity ? 0 : Math.max(1, Math.ceil(end - performance.now()));
  }
  // Explicit cleanup timeouts remain usable after the launch is cancelled.
  const shell = async (command, cleanupTimeout) => {
    const data = await adb.execute('shell:' + command, cleanupTimeout ?? remaining(), cleanupTimeout ? undefined : signal);
    return data.toString().trim();
  };
  let browser, remote, launched = false, pid, closing;
  const stop = () => closing ??= (async () => {
    try {
      if (browser?.isConnected()) await browser.close();
      else remote?.destroy();
    } finally {
      try {
        if (launched && pid && await shell('pidof ' + pkg, 3000) === pid)
          await shell('am force-stop ' + pkg, 3000);
      } finally {
        active.delete(serial);
        owned.delete(stop);
      }
    }
  })();
  try {
    if (await shell('pidof ' + pkg)) throw Error('A clean test emulator with Chrome stopped is required');
    const line = [...flags, '--remote-debugging-socket-name=' + name].join(' ');
    try {
      await adb.push(Buffer.from(line), temp, 0o644, remaining(), signal);
      if (await shell('ln ' + temp + ' ' + file + ' && echo created') !== 'created')
        throw Error('Could not reserve Android Chrome command line');
      const output = await shell('am start -a android.intent.action.VIEW -d about:blank ' + pkg);
      if (/Error:|Exception/.test(output)) throw Error('Could not launch Android Chrome: ' + output);
      launched = true;
      // Collect the process identity even if the device closes during startup.
      pid = await shell('pidof ' + pkg, 3000);
      for (;;) {
        signal.throwIfAborted();
        if (/^\d+$/.test(pid)) {
          try { remote = await adb.openView(name, remaining(), signal); break; }
          catch (error) {
            if (error.code !== 'ADB_SOCKET_UNAVAILABLE') throw error;
          }
        }
        await delay(50);
        pid = await shell('pidof ' + pkg);
      }
    } finally {
      const cleanup = 'if [ ' + file + ' -ef ' + temp + ' ]; then rm ' + file + ' || exit 1; fi; rm -f ' + temp + ' && echo removed';
      if (await shell(cleanup, 3000) !== 'removed') throw Error('Could not remove temporary Android launch settings');
    }
    const abort = () => remote.destroy();
    signal.addEventListener('abort', abort, {once:true});
    let result;
    try {
      result = await attachView(remote, chromium, remaining(), context);
      browser = result.browser;
      signal.throwIfAborted();
    } finally { signal.removeEventListener('abort', abort); }
    const instance = result.page.context();
    const close = instance.close.bind(instance);
    instance.close = async options => {
      try { await close(options); }
      finally { await stop(); }
    };
    owned.add(stop);
    browser.once('disconnected', () => { void stop().catch(() => {}); });
    return instance;
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}
