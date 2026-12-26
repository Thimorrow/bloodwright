// The same debug implementation used by the pinned test server.
import { createRequire } from 'node:module';
const {debug} = createRequire(import.meta.url)('../bench/node_modules/playwright-core/lib/utilsBundle.js');
export default debug;
