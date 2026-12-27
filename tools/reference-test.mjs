// The pinned pageTest and browserTest entry points use the Blood fixtures.
import { test as clientTest, expect as baseExpect } from '../client/test.js';
import { commonFixtures } from '../.reference/playwright/tests/config/commonFixtures.ts';
import { createStartRemoteServerFixture } from './reference-remote-server.mjs';
export * from '../client/test.js';
const withCommon = clientTest.extend(commonFixtures);
export const test = withCommon.extend({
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
