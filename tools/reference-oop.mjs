// The pinned run-driver fixture launches in a separate process. Keep session
// ownership there and let the test's Blood driver attach over loopback CDP.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from '../client/index.js';

export const oop = {
  async start(env) {
    const child = fork(new URL(import.meta.url), [], {env:{...process.env, ...env}, execArgv:[]});
    const exited = once(child, 'exit');
    let client;
    const stop = async () => {
      if (child.connected) child.disconnect();
      const [code, signal] = await exited;
      await client?.close();
      if (code !== 0) throw Error('Bloodwright driver exited with ' + (signal || code));
    };
    const launch = async (options = {}) => {
      try {
        const response = once(child, 'message');
        child.send(options);
        const [{endpoint, error}] = await Promise.race([response, exited.then(() => {
          throw Error('Bloodwright driver exited before launch');
        })]);
        if (error) throw Error(error);
        return client = await chromium.connectOverCDP(endpoint, {isLocal:true});
      } catch (error) {
        await stop().catch(() => {});
        throw error;
      }
    };
    return {playwright:{chromium:{launch}}, stop};
  },
};

if (import.meta.main) {
  const disconnected = once(process, 'disconnect');
  const [options] = await Promise.race([once(process, 'message'), disconnected]);
  if (!process.connected) process.exit(0);
  let browser;
  try {
    browser = await chromium.launch(options);
    if (process.connected) process.send({endpoint:browser._cdp.endpoint});
    await disconnected;
  } catch (error) {
    if (process.connected) process.send({error:error.message});
  } finally {
    await browser?.close();
  }
}
