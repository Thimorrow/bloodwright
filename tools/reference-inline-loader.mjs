// Runs on Node's loader thread. Earlier hooks see the real URL, while hooks
// installed by the config can distinguish the preflight from the import.
const suffix = '.esm.preflight';
export async function resolve(specifier, context, next) {
  if (specifier === '@playwright/test' || specifier === 'playwright/test')
    return {url:new URL('../client/test.js', import.meta.url).href, shortCircuit:true};
  if (!specifier.endsWith(suffix)) return next(specifier, context);
  const resolved = await next(specifier.slice(0, -suffix.length), context);
  return {...resolved, url:resolved.url + suffix};
}
