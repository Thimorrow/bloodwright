// Test hosts start in the package folder. Node would resolve the preloads in
// NODE_OPTIONS there, so run them once the host is in the project folder.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Split like Node: at spaces outside of double quotes, with backslash escapes inside.
function parse(options) {
  const rest = [], required = [], imported = [];
  const words = options.match(/(?:"(?:\\.|[^"\\])*"|[^ "])+/g) ?? [];
  const value = word => word?.replace(/"((?:\\.|[^"\\])*)"/g, (_, text) => text.replace(/\\(.)/g, '$1'));
  for (let i = 0; i < words.length; ++i) {
    const [, flag, inline] = value(words[i]).match(/^(--require|-r|--import)(?:=(.*))?$/s) ?? [];
    if (!flag) rest.push(words[i]);
    else (flag === '--import' ? imported : required).push(inline ?? value(words[++i]) ?? '');
  }
  return {rest:rest.join(' '), required, imported};
}

export const withoutPreloads = options => parse(options).rest;

export async function runPreloads(options, cwd) {
  const parentURL = pathToFileURL(join(cwd, 'preload.js')).href;
  const {required, imported} = parse(options);
  // Node runs every --require before the first --import.
  for (const name of required) createRequire(parentURL)(name);
  for (const name of imported) {
    const hooks = registerHooks({resolve:(id, context, next) =>
      next(id, context.parentURL === import.meta.url ? {...context, parentURL} : context)});
    try { await import(name); } finally { hooks.deregister(); }
  }
}
