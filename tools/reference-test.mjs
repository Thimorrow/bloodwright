// The pinned pageTest and browserTest entry points use the Blood fixtures.
import { test as clientTest, expect as baseExpect } from '../client/test.js';
import { fileURLToPath } from 'node:url';
import { commonFixtures } from '../.reference/playwright/tests/config/commonFixtures.ts';
import { createStartRemoteServerFixture } from './reference-remote-server.mjs';
export * from '../client/test.js';
const cli = fileURLToPath(new URL('../client/cli/main.js', import.meta.url));
const withCommon = clientTest.extend({
  ...commonFixtures,
  childProcess: async ({}, use, info) => commonFixtures.childProcess({}, start => use(params => {
    const command = [...params.command];
    const index = command.indexOf('launch-server');
    if (index > 1 && /[\\/]packages[\\/]playwright-core[\\/]cli\.js$/.test(command[index - 1]))
      command[index - 1] = cli;
    return start({...params, command});
  }), info),
});
// Upstream's own command line is not built in the reference checkout.
const CLI = /\/packages\/playwright-core\/cli\.js$/;
const runServer = fileURLToPath(new URL('../client/run-server.mjs', import.meta.url));
export const test = withCommon.extend({
  childProcess: async ({childProcess}, use) => {
    await use(params => {
      const [node, script, name] = params.command;
      if (node !== 'node' || !CLI.test(script ?? '') || name !== 'run-server') return childProcess(params);
      return childProcess({...params, command:[process.execPath, runServer, ...params.command.slice(2)]});
    });
  },
  startRemoteServer: createStartRemoteServerFixture(withCommon),
});
export { test as baseTest, test as browserTest, test as contextTest, test as playwrightTest };

// Match pageTest's indentation rules, preserving every nonblank line.
export const expect = baseExpect.extend({
  toContainYaml(received, expected) {
    const lines = expected.split('\n').filter(line => line.trim());
    const indent = Math.min(...lines.map(line => line.search(/\S/)));
    const block = lines.map(line => line.slice(indent)).join('\n');
    return {
      pass: received.includes(block),
      message: () => 'Expected snapshot ' + (this.isNot ? 'not ' : '') + 'to contain:\n' + block + '\nReceived:\n' + received,
    };
  },
});
