// Own one Selenium session for the Blood driver. This process outlives a killed
// client or driver, so the session ends on every path. The copying itself is
// left to cdp-transport.mjs, which shares this process's standard streams.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { closeSession, openSession, sessionSocket } from './selenium.js';

const { selenium, timeout } = JSON.parse(process.env.BLOOD_BROWSER_SETUP);
// Ctrl+C reaches the whole process group. The copying child ends, then we do.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {});
process.stdout.on('error', () => {});

let session;
try {
  session = await openSession(selenium);
  const endpoint = await sessionSocket(session, selenium.hub);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./cdp-transport.mjs', import.meta.url))], {
    stdio:'inherit', env:{...process.env, BLOOD_BROWSER_SETUP:JSON.stringify({endpoint, headers:selenium.headers, timeout})},
  });
  await once(child, 'exit');
} catch (error) {
  process.stdout.write(JSON.stringify({method:'Transport.closed', params:{reason:error.message}}) + '\0');
}
if (session) await closeSession(session).catch(error => console.error('Selenium session cleanup failed: ' + error.message));
