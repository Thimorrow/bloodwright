// Adapt only the pinned show-trace invocation. Keep the runner's ownership
// of streams, process groups, and teardown through the common child fixture.
import { fileURLToPath } from 'node:url';
import { test } from './reference-test.mjs';
export { expect } from './reference-test.mjs';
const cli = fileURLToPath(new URL('../.reference/playwright/packages/playwright-core/cli.js',import.meta.url));
const viewer = fileURLToPath(new URL('./reference-viewer-static.mjs',import.meta.url));
export const playwrightTest = test.extend({
  childProcess: async ({childProcess}, use) => {
    await use(params => {
      const [node, file, action, ...args] = params.command;
      if (node !== 'node' || file !== cli || action !== 'show-trace') return childProcess(params);
      const child = childProcess({...params, command:[process.execPath, viewer, ...args]});
      const wait = child.waitForOutput.bind(child);
      child.waitForOutput = (...params) => Promise.race([
        wait(...params),
        child.exited.then(({exitCode}) => {
          throw Error('Trace viewer exited before startup (' + exitCode + '): ' + child.stderr.slice(-800));
        }),
      ]);
      return child;
    });
  },
});
