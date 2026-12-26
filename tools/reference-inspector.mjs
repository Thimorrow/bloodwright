// Entry points for the pinned tests/library/inspector files. Everything here
// connects unmodified test code to Blood. It does not implement any behavior.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectorsForTest } from '../client/recorder/index.js';
import { test } from './reference-test.mjs';

export { expect } from './reference-test.mjs';

// The upstream decorator reports a method call as a test step.
export function step(target, context) {
  return function(...args) {
    return test.step(this.constructor.name + '.' + String(context.name), () => target.apply(this, args));
  };
}

// The fixture attaches to the inspector by endpoint. Hand out the client of the
// Blood-owned browser which displays it. No upstream driver is involved.
export const inprocess = {
  createInProcessPlaywright: () => ({chromium:{
    async connectOverCDP({wsEndpoint}) {
      const browser = inspectorsForTest.get(wsEndpoint);
      if (!browser) throw Error('Unknown inspector endpoint');
      return browser;
    },
  }}),
};

const upstreamCLI = /[\\/]packages[\\/]playwright-core[\\/]cli\.js$/;
const codegen = fileURLToPath(new URL('../client/codegen-cli.mjs', import.meta.url));

export const contextTest = test.extend({
  launchOptions: async ({}, use) => use({}),
  proxyServer: async ({}, use) => { throw Error('The proxyServer fixture is not implemented'); },
  // Only the codegen command can be started, directly and without a shell.
  childProcess: async ({}, use) => {
    const running = [];
    await use(({command, env = {}}) => {
      if (command[0] !== 'node' || !upstreamCLI.test(command[1]) || command[2] !== 'codegen')
        throw Error('Unexpected test process: ' + command.slice(0, 3).join(' '));
      const child = spawn(process.execPath, [codegen, ...command.slice(3)], {
        env:Object.fromEntries(Object.entries({...process.env, ...env, DEBUG:''}).filter(([, v]) => v !== undefined)),
        stdio:['pipe','pipe','pipe'],
      });
      const item = {output:'', process:child, write:chars => child.stdin.write(chars), kill:async (signal = 'SIGKILL') => { child.kill(signal); await item.exited; }};
      child.stdin.on('error', () => {});
      for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { item.output += data; });
      item.exited = new Promise(resolve => child.on('close', (exitCode, signal) => resolve({exitCode, signal})));
      item.cleanExit = async () => {
        const {exitCode, signal} = await item.exited;
        if (exitCode || signal) throw Error('codegen failed (' + (signal || exitCode) + '):\n' + item.output);
      };
      running.push(item);
      return item;
    });
    for (const item of running) if (item.process.exitCode === null && item.process.signalCode === null) await item.kill();
  },
});
