// Test hosts start in the package folder. Node would resolve the preloads in
// NODE_OPTIONS there, so run them once the host is in the project folder.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const preload = /(^|\s)(--require|-r|--import)(?:=|\s+)("(?:\\.|[^"\\])*"|\S+)/g;

export const withoutPreloads = options => options.replace(preload, '$1').trim();

export async function runPreloads(options, cwd) {
  const parentURL = pathToFileURL(join(cwd, 'preload.js')).href;
  const found = [...options.matchAll(preload)].map(([, , flag, value]) =>
    ({esm:flag === '--import', name:value.startsWith('"') ? value.slice(1, -1).replace(/\\(.)/g, '$1') : value}));
  // Node runs every --require before the first --import.
  for (const {name} of found.filter(({esm}) => !esm)) createRequire(parentURL)(name);
  for (const {name} of found.filter(({esm}) => esm)) {
    const hooks = registerHooks({resolve:(id, context, next) =>
      next(id, context.parentURL === import.meta.url ? {...context, parentURL} : context)});
    try { await import(name); } finally { hooks.deregister(); }
  }
}
