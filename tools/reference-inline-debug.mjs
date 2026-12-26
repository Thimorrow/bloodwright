// Use the debug dependency from the pinned local development bundle.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
export default require('../bench/node_modules/playwright-core/lib/utilsBundle.js').debug;
