import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

// Browser wrappers are shell scripts and need the system's basic tools.
export const toolPath = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);

// Executables and the display which the parent resolved for its own browsers.
export function browserEnvironment() {
  // Only reviewed upstream projects with synthetic data use full input traces.
  const env = {BLOOD_TRACE_INPUTS:'1'};
  for (const key of ['CHROMIUM', 'CHROMIUM_HEADED', 'FIREFOX', 'WEBKIT', 'BLOOD_FFMPEG', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'])
    if (process.env[key]) env[key] = process.env[key];
  if (env.DISPLAY && !env.XAUTHORITY) env.XAUTHORITY = join(homedir(), '.Xauthority');
  return env;
}
