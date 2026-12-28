// Installed Chromium distributions for launch({channel}). The driver still starts
// them with its own temporary profile. Other channel names keep the default build.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const installed = {
  linux: {
    msedge: '/opt/microsoft/msedge/msedge',
    'chrome': '/opt/google/chrome/chrome',
    'chrome-beta': '/opt/google/chrome-beta/chrome',
    'chrome-dev': '/opt/google/chrome-unstable/chrome',
  },
  darwin: {
    msedge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    'chrome': '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'chrome-beta': '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
    'chrome-dev': '/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
  },
}[process.platform] ?? {};

export function channelExecutable(engine, channel) {
  if (engine !== 'chromium') return undefined;
  if (channel === 'msedge' && process.platform === 'win32') {
    for (const dir of [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA]) {
      if (!dir) continue;
      const path = join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
      if (existsSync(path)) return path;
    }
    throw Error('Microsoft Edge is not installed');
  }
  if (!Object.hasOwn(installed, channel ?? '')) {
    if (channel === 'msedge') throw Error('Microsoft Edge is not supported on this platform');
    return undefined;
  }
  const path = installed[channel];
  if (!existsSync(path)) throw Error(`Chromium distribution '${channel}' is not found at ${path}`);
  return path;
}
