import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { chromium } from './browser-types.js';
import { Adb, endpoint, writeSocket } from './android-adb.js';
import { launchAndroidBrowser } from './android-browser.js';
import { connectAndroid, serveAndroid } from './android-server.js';
import { driverConnection } from './android-driver.js';
import { createAndroidUI } from './android-ui.js';
import { createView } from './android-webview.js';
import { installEvents } from './events.js';

function checkedTimeout(value) {
  if (!Number.isInteger(value) || value < 0 || value > 2147483647)
    throw RangeError('Invalid Android timeout');
  return value;
}

export const _android = createAndroid();

function createAndroid() {
  let timeout = 30000;
  return {
    setDefaultTimeout(value) { timeout = checkedTimeout(value); },
    async devices(options = {}) {
      const found = await selectDevice(options, timeout);
      return found ? [await acquire(found, timeout)] : [];
    },
    async launchServer(options = {}) {
      const found = await selectDevice({host:options.adbHost, port:options.adbPort}, timeout);
      if (options.deviceSerialNumber !== undefined && found?.serial !== options.deviceSerialNumber)
        throw Error("No device with serial number '" + options.deviceSerialNumber + "'");
      if (!found) throw Error('No dedicated Android emulator is attached');
      return serveAndroid({serial:found.serial, transport:found.transport}, options);
    },
    async connect(url, options = {}) {
      const limit = checkedTimeout(options.timeout ?? timeout);
      return connectAndroid(url, limit, async identity => {
        const found = await selectDevice({host:options.adbHost, port:options.adbPort, omitDriverInstall:options.omitDriverInstall}, limit);
        if (!found || found.serial !== identity.serial || found.transport !== identity.transport)
          throw Error('Android server is not using the selected local emulator');
        return acquire(found, timeout);
      });
    },
  };
}

async function selectDevice(options, timeout) {
  const address = endpoint(options);
  const serial = process.env.BLOOD_TEST_ANDROID_EMULATOR;
  if (!serial) return;
  if (!/^emulator-[1-9]\d{0,4}$/.test(serial) || Number(serial.slice(9)) > 65535)
    throw Error('BLOOD_TEST_ANDROID_EMULATOR must name a dedicated emulator-NNNN');
  const transport = await new Adb(address).find(serial, timeout);
  if (transport) return {address, serial, transport, omitDriverInstall:options.omitDriverInstall};
}

async function acquire({address, serial, transport, omitDriverInstall}, timeout) {
  const adb = new Adb(address, transport);
  try {
    const model = (await adb.execute('shell:getprop ro.product.model', timeout)).toString().trim();
    if (!model) throw Error('Missing Android device model');
    return await createDevice(adb, chromium, serial, model, timeout, omitDriverInstall);
  } catch (error) {
    adb.close();
    throw error;
  }
}

function androidSocket(remote) {
  let resolveClosed;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const socket = {
    write(data) { return writeSocket(remote, data); },
    close() {
      remote.destroy();
      return closed;
    },
    [Symbol.asyncDispose]() { return socket.close(); },
  };
  // Preserve any bytes received alongside the ADB handshake until the
  // caller subscribes. Pausing also gives the stream backpressure.
  installEvents(socket, event => {
    if (event === 'data') {
      if (socket.listenerCount('data')) remote.resume();
      else remote.pause();
    }
  });
  remote.pause();
  remote.on('data', data => {
    socket._emit('data', data);
    if (!socket.listenerCount('data')) remote.pause();
  });
  function close() {
    resolveClosed();
    socket._emit('close');
  }
  if (remote.closed) queueMicrotask(close);
  else remote.once('close', close);
  return socket;
}

async function createDevice(adb, chromium, serial, model, timeout, omitDriverInstall) {
  const views = new Map();
  const owned = new Set();
  const lifetime = new AbortController();
  let timer, closed = false, launching, closing;
  const device = {
    _timeout:timeout,
    ...createAndroidUI(value => checkedTimeout(value ?? device._timeout),
      driverConnection(adb, lifetime.signal, omitDriverInstall)),
    serial:() => serial,
    model:() => model,
    setDefaultTimeout(value) { device._timeout = checkedTimeout(value); },
    async launchBrowser(options) {
      if (closed) throw Error('Android device closed');
      if (launching) throw Error('Android browser launch is already pending');
      launching = launchAndroidBrowser(adb, chromium, device, options, owned, lifetime.signal);
      try { return await launching; }
      finally { launching = undefined; }
    },
    async shell(command) {
      if (closed) throw Error('androidDevice.shell: Target page, context or browser has been closed');
      if (typeof command !== 'string') throw TypeError('Expected Android shell command');
      return adb.execute('shell:' + command, device._timeout);
    },
    async open(command) {
      if (closed) throw Error('Android device closed');
      return androidSocket(await adb.openShell(command, device._timeout));
    },
    async installApk(file, {args = ['-r', '-t', '-S']} = {}) {
      if (closed) throw Error('Android device closed');
      const data = typeof file === 'string' ? await readFile(file, {signal:lifetime.signal}) : file;
      await adb.install(data, args, device._timeout, lifetime.signal);
    },
    [Symbol.asyncDispose]() { return device.close(); },
    async push(file, path, {mode = 0o644} = {}) {
      if (closed) throw Error('Android device closed');
      if (typeof file !== 'string' && !Buffer.isBuffer(file))
        throw TypeError('Expected a local file path or Buffer');
      const content = typeof file === 'string' ? await readFile(file) : file;
      await adb.push(content, path, mode, device._timeout);
    },
    async screenshot({path} = {}) {
      if (closed) throw Error('Android device closed');
      const data = await adb.execute('exec:screencap -p', device._timeout);
      if (!data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
        throw Error('Expected PNG from Android screencap');
      if (path) {
        await mkdir(dirname(path), {recursive:true});
        await writeFile(path, data);
      }
      return data;
    },
    webViews:() => Array.from(views.values(), item => item.view),
    async webView({pkg, socketName}, options = {}) {
      if (closed) throw Error('Android device closed');
      if (!pkg && !socketName) throw Error('Expected WebView pkg or socketName');
      const matches = view => (!pkg || view.pkg() === pkg) && (!socketName || views.get(socketName)?.view === view);
      return device.webViews().find(matches) ?? device.waitForEvent('webview', {predicate:matches, timeout:options.timeout});
    },
    close() {
      if (closing) return closing;
      closed = true;
      lifetime.abort(Error('Android device closed'));
      clearTimeout(timer);
      closing = Promise.resolve().then(async () => {
        if (launching) await launching.catch(() => {});
        const results = await Promise.allSettled([...owned].map(stop => stop()));
        adb.close();
        const pending = Array.from(views.values(), item => item.close());
        views.clear();
        device._emit('close', device);
        await Promise.all(pending);
        const failure = results.find(item => item.status === 'rejected');
        if (failure) throw failure.reason;
      });
      return closing;
    },
  };
  installEvents(device);

  async function refresh() {
    const sockets = (await device.shell('cat /proc/net/unix')).toString();
    const names = new Set();
    for (const [, name, digits] of sockets.matchAll(/@(webview_devtools_remote_(?:(\d+)(?:_[\w.-]+)?|[a-zA-Z_][\w.-]*))\s*$/gm)) {
      names.add(name);
      if (views.has(name)) continue;
      const pkg = digits ? (await device.shell('cat /proc/' + digits + '/cmdline')).toString().split('\0')[0].trim() : '';
      if (closed) return;
      if (digits && (!pkg || /\s/.test(pkg))) continue;
      const item = createView(adb, chromium, device, name, digits ? Number(digits) : -1, pkg);
      views.set(name, item);
      device._emit('webview', item.view);
    }
    for (const [name, item] of views) {
      if (names.has(name)) continue;
      views.delete(name);
      await item.close();
    }
  }

  async function poll() {
    try {
      await refresh();
      if (!closed) timer = setTimeout(poll, 500).unref();
    } catch {
      await device.close().catch(() => {});
    }
  }
  await refresh();
  timer = setTimeout(poll, 500).unref();
  return device;
}
