// The Blood parent owns discovery, browser matrix, retries, deadlines and reporting.
// This process only loads user JS/TS and invokes a selected callback with fixtures.
import { createInterface } from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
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
async function invoke(browser, title, retry) {
  const entry = registry.get(title);
  if (!entry) throw Error('Test changed since discovery: ' + title);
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
    // All tests in a reused worker share the same registration objects.
    for (const scope of entry.scopes.toReversed())
      for (const hook of scope.after) {
        try { await hook(...args); } catch (error) { errors.push(error); }
      }
    for (const owned of browser.contexts()) await owned.close();
  }
  if (errors.length) throw new AggregateError(errors, title);
}

// A reused worker keeps the JS module and browser, never a test context.
// Keep user logs out of the parent protocol, even for callbacks that run late.
async function serve() {
  const write = process.stdout.write.bind(process.stdout);
  const logs = new AsyncLocalStorage();
  for (const stream of ['stdout', 'stderr']) {
    const original = process[stream].write.bind(process[stream]);
    process[stream].write = (chunk, encoding, callback) => {
      const current = logs.getStore();
      if (!current) return stream === 'stderr' ? original(chunk, encoding, callback) : process.stderr.write(chunk, encoding, callback);
      if (current[stream].length < 262144) current[stream] += String(chunk).slice(0, 262144 - current[stream].length);
      const done = typeof encoding === 'function' ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    };
  }
  await import(pathToFileURL(path).href);
  const browser = await engines[engine].launch();
  try {
    const inputs = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of inputs) {
      const {title, retry} = JSON.parse(line);
      const output = { title, retry, ok: true, stdout: '', stderr: '' };
      try {
        await logs.run(output, () => invoke(browser, title, retry));
        if (!browser.isConnected()) throw Error('A reused test closed the shared browser');
      } catch (err) {
        output.ok = false;
        output.stderr += inspect(err, {depth:4}).slice(0, 65536);
      }
      write(JSON.stringify(output) + '\n');
      if (!output.ok) break;
    }
  } finally {
    await browser.close();
  }
}

if (action === 'serve') {
  await serve();
} else {
  if (action === 'list') console.log = console.error;
  await import(pathToFileURL(path).href);
  if (action === 'list') {
    process.stdout.write(JSON.stringify([...registry.keys()]));
  } else {
    const browser = await engines[engine].launch();
    try { await invoke(browser, title, retry); }
    finally { await browser.close(); }
  }
}
