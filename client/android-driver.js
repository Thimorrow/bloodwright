import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const service = 'playwright_android_driver_socket';
const runner = 'com.microsoft.playwright.androiddriver.test/androidx.test.runner.AndroidJUnitRunner';

// Installation is opt-in. Prefer a running driver, then the caller's local
// APKs or the instrumentation already installed on the selected emulator.
export function driverConnection(adb, signal, omitDriverInstall) {
  const directory = !omitDriverInstall && process.env.BLOOD_ANDROID_DRIVER_DIR;
  let installed = false, instrumentation;
  return async remaining => {
    const open = () => adb.openView(service, remaining(), signal);
    try { return await open(); }
    catch (error) {
      if (error.code !== 'ADB_SOCKET_UNAVAILABLE') throw error;
    }
    if (directory && !installed) {
      const files = await Promise.all(['android-driver.apk', 'android-driver-target.apk']
        .map(name => readFile(join(directory, name), {signal})));
      for (const file of files) await adb.install(file, ['-r', '-t', '-S'], remaining(), signal);
      installed = true;
    }
    remaining();
    let started;
    if (!instrumentation || instrumentation.done) {
      const current = instrumentation = {};
      started = new AbortController();
      adb.execute('shell:am instrument -w ' + runner, 0, AbortSignal.any([signal, started.signal])).then(result => {
        current.error = Error('Android instrumentation stopped before connecting: ' +
          result.toString().trim().slice(-512));
      }, error => { current.error = error; }).finally(() => { current.done = true; });
    }
    try {
      for (;;) {
        signal.throwIfAborted();
        if (instrumentation.done) throw instrumentation.error;
        await delay(Math.min(100, remaining()), undefined, {signal});
        try { return await open(); }
        catch (error) {
          if (error.code !== 'ADB_SOCKET_UNAVAILABLE') throw error;
        }
      }
    } catch (error) {
      if (started) {
        started.abort(error);
        instrumentation = undefined;
      }
      throw error;
    }
  };
}
