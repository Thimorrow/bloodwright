// Test hosts start in the package folder. Node would resolve the preloads in
// NODE_OPTIONS there, so run them once the host is in the project folder.
import { createRequire, registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Split like Node: at spaces outside of double quotes, with backslash escapes inside.
function parse(options) {
  let frozen = false;
  const rest = [], required = [], imported = [];
  const words = options.match(/(?:"(?:\\.|[^"\\])*"|[^ "])+/g) ?? [];
  const value = word => word?.replace(/"((?:\\.|[^"\\])*)"/g, (_, text) => text.replace(/\\(.)/g, '$1'));
  for (let i = 0; i < words.length; ++i) {
    if (value(words[i]) === '--frozen-intrinsics') frozen = true;
    const [, flag, inline] = value(words[i]).match(/^(--require|-r|--import)(?:=(.*))?$/s) ?? [];
    if (!flag) rest.push(words[i]);
    else (flag === '--import' ? imported : required).push(inline ?? value(words[++i]) ?? '');
  }
  return {frozen, rest:rest.join(' '), required, imported};
}

export function hostOptions(env) {
  const {rest, required, frozen} = parse(env.NODE_OPTIONS);
  if (!frozen || !required.length) return rest;
  // Node freezes builtins after --require, before the host module can run.
  env.BLOOD_EARLY_REQUIRES = JSON.stringify(required);
  const bootstrap = fileURLToPath(new URL('./early-requires.cjs', import.meta.url));
  return rest + ' --require ' + JSON.stringify(bootstrap);
}

export async function runPreloads(options, cwd) {
  const parentURL = pathToFileURL(join(cwd, 'preload.js')).href;
  const {required, imported, frozen} = parse(options);
  // Node runs every --require before the first --import.
  if (!frozen) for (const name of required) createRequire(parentURL)(name);
  for (const name of imported) {
    const hooks = registerHooks({resolve:(id, context, next) =>
      next(id, context.parentURL === import.meta.url ? {...context, parentURL} : context)});
    try { await import(name); } finally { hooks.deregister(); }
  }
}
