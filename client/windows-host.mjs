// The scheduler supplies these assignments as separate arguments, never shell text.
import {fileURLToPath} from 'node:url';
const host = new URL('./spec-host.mjs', import.meta.url);
// Fixtures can start a driver with a different working directory.
process.env.BLOOD_WINDOWS_PIPE = fileURLToPath(new URL('./windows-pipe.mjs', import.meta.url));
process.env.BLOOD_WINDOWS_NODE = process.execPath;
const args = process.argv.slice(1);
while (args.length && args[0] !== 'node') {
  const entry = args.shift();
  const match = /^(NODE_COMPILE_CACHE|TEST_WORKER_INDEX|TEST_PARALLEL_INDEX|BLOOD_INLINE_PROJECT|BLOOD_PRELAUNCH)=([\s\S]*)$/.exec(entry);
  if (!match) throw Error('Unexpected test host option');
  process.env[match[1]] = match[2];
}
if (args.shift() !== 'node' || args.shift() !== 'client/spec-host.mjs') throw Error('Unexpected test host');
process.argv = [process.execPath, fileURLToPath(host), ...args];
await import(host);
