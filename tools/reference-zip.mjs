// The HAR specs build and unpack archives with the libraries that the pinned
// Playwright package already contains.
import utils from '../bench/node_modules/playwright-core/lib/utilsBundle.js';
import core from '../bench/node_modules/playwright-core/lib/coreBundle.js';
export const {ZipFile} = utils.yazl;
export const {extractZip} = core.utils;
