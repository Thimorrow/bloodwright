import { createRequire } from 'node:module';

// The installed CLI declares playwright-core. In a source checkout it lives
// under bench. Only its image decoders are used, and only for images whose
// bytes differ.
const require = createRequire(new URL('../bench/package.json', import.meta.url));

function pinned(module) {
  try { return require('playwright-core/lib/' + module); }
  catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    throw Error('Comparing JPEG and WebP images requires playwright-core. In a source checkout, run ./pw install.', {cause:error});
  }
}

const formats = {
  'image/jpeg':{
    name:'JPEG',
    matches:bytes => bytes[0] === 0xff && bytes[1] === 0xd8,
    decode:bytes => pinned('utilsBundle').jpegjs.decode(bytes, {maxMemoryUsageInMB:5 * 1024}),
  },
  'image/webp':{
    name:'WEBP',
    matches:bytes => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP',
    decode:bytes => pinned('coreBundle').utils.decodeWebp(bytes),
  },
};

export function decodeImage(bytes, mime, role) {
  const format = formats[mime];
  if (!format.matches(bytes)) throw Error('Could not decode ' + role + ' image as ' + format.name + '.');
  const {width, height, data} = format.decode(bytes);
  return {width, height, rgba:data};
}
