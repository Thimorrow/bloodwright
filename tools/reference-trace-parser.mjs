import { createRequire } from 'node:module';
const bundle = createRequire(new URL('../bench/package.json', import.meta.url))('playwright-core/lib/coreBundle');
export const { tools, utils, iso } = bundle;
