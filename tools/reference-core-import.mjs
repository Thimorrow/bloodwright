// The import probes start a fresh Node process, outside the spec host's
// module hooks. Let them load this checkout's client at the pinned core path.
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

const core = fileURLToPath(new URL('../.reference/playwright/packages/playwright-core', import.meta.url));
const paths = new Set([core, realpathSync(core)]);
const client = new URL('../client/index.js', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (paths.has(specifier)) return {url:client, shortCircuit:true};
    return next(specifier, context);
  },
});
