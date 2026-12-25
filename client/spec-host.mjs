// The Blood parent owns discovery, browser matrix, retries, deadlines and reporting.
// This process only loads user JS/TS and invokes a selected callback with fixtures.
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { registry, test } from './test.js';
import * as engines from './index.js';

const [path, action, title, engine, retry] = process.argv.slice(2);
// Resolve the standard import only inside this child. Never change the user's
// project, node_modules tree, or the upstream reference process.
registerHooks({
  resolve(specifier, context, next) {
    if (process.env.BLOOD_UPSTREAM_URL && specifier === './pageTest' && context.parentURL === pathToFileURL(path).href)
      return {url: new URL('./test.js', import.meta.url).href, shortCircuit: true};
    if (specifier === '@playwright/test' || specifier === 'playwright/test')
      return {url: new URL('./test.js', import.meta.url).href, shortCircuit: true};
    if (specifier === 'playwright' || specifier === 'playwright-core')
      return {url: new URL('./index.js', import.meta.url).href, shortCircuit: true};
    return next(specifier, context);
  },
});
if (action === 'list') console.log = console.error;
await import(pathToFileURL(path).href);
if (action === 'list') {
  process.stdout.write(JSON.stringify([...registry.keys()]));
} else {
  const entry = registry.get(title);
  if (!entry) throw Error('Test changed since discovery: ' + title);
  const browser = await engines[engine].launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const info = { title, retry: Number(retry), annotations: [] };
    test.info = () => info;
    const server = process.env.BLOOD_UPSTREAM_URL ? { PREFIX: process.env.BLOOD_UPSTREAM_URL } : undefined;
    const args = [{ page, context, browser, browserName: engine, server }, info];
    const errors = [];
    try {
      for (const scope of entry.scopes)
        for (const hook of scope.before) await hook(...args);
      await entry.callback(...args);
    } catch (error) {
      errors.push(error);
    } finally {
      for (const scope of entry.scopes.reverse())
        for (const hook of scope.after) {
          try { await hook(...args); } catch (error) { errors.push(error); }
        }
      await context.close();
    }
    if (errors.length) throw new AggregateError(errors, title);
  } finally {
    await browser.close();
  }
}
