import {existsSync} from 'node:fs';
import {join} from 'node:path';

export function windowsEnvironment(env, root, cache) {
  if (process.arch !== 'x64') throw Error('Bloodwright requires x64 Node on Windows');
  const curl = join(root, 'native/win32-x64/curl.exe');
  if (existsSync(curl)) env.BLOOD_API_CURL ||= curl;
  env.BLOOD_WINDOWS_HOST = join(root, 'client/windows-host.mjs');
  env.BLOOD_WINDOWS_PIPE = join(root, 'client/windows-pipe.mjs');
  env.BLOOD_WINDOWS_NODE = process.execPath;
  env.PLAYWRIGHT_BROWSERS_PATH = cache;
  const paths = {
    CHROMIUM:'chromium_headless_shell-1260/chrome-headless-shell-win64/chrome-headless-shell.exe',
    FIREFOX:'firefox-1589/firefox/firefox.exe',
    WEBKIT:'webkit-2413/Playwright.exe',
    BLOOD_FFMPEG:'ffmpeg-1013/ffmpeg-win64.exe',
  };
  for (const [key, file] of Object.entries(paths)) {
    const path = join(cache, file);
    if (!env[key] && existsSync(path)) env[key] = path;
  }
}
