// Expose the CommonJS default as a callable ESM default for unit.spec.ts only.
import reference from './reference-deps/node_modules/ssim.js/dist/index.js';
export default reference.default;
