// Adapt Blood's stdio to the extra pipe handles expected by Playwright browsers.
import {spawn} from 'node:child_process';

const [engine, executable, ...args] = process.argv.slice(3);
const env = {...process.env};
delete env.BLOOD_BROWSER_SETUP;
delete env.BLOOD_FIREFOX_PREFS;
if (engine === 'firefox') Object.assign(env, {
  MOZ_DISABLE_SAFE_MODE_KEY:'1', MOZ_REMOTE_SETTINGS_DISABLED:'1', MOZ_REMOTE_SETTINGS_DEVTOOLS:'1',
});
const child = spawn(executable, args, {
  env, windowsHide:true, stdio:['ignore','ignore','inherit','pipe','pipe'],
});
child.on('error', error => {
  console.error(error.message);
  process.exitCode = 1;
  process.stdin.destroy();
});
if (child.pid) {
  const stop = () => { if (child.exitCode === null) child.kill(); };
  process.on('exit', stop);
  process.stdout.on('error', stop);
  child.stdio[3].on('error', stop);
  child.stdio[4].on('error', stop);
  // Chromium receives Browser.close. Let it finish before closing its input.
  process.stdin.pipe(child.stdio[3], {end:engine !== 'chromium'});
  child.stdio[4].pipe(process.stdout);
  // Firefox exits on EOF. Bound the lifetime if the driver disappears.
  process.stdin.on('end', () => setTimeout(stop, 7000).unref());
  child.on('exit', code => {
    process.stdin.destroy();
    process.exitCode = code ?? 1;
  });
}
