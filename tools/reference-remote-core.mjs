// Conformance-only. browsertype-connect.spec.ts starts one server in its own
// process through Playwright's bundle. Its protocol differs from ours, so give
// the test our run-server and keep the pinned helpers for everything else.
import core from '../bench/node_modules/playwright-core/lib/coreBundle.js';
import { PlaywrightServer } from '../client/run-server.mjs';

export const { utils, getUserAgent, getPlaywrightVersion } = core;
export const remote = { PlaywrightServer };
