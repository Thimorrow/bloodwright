// The Blood parent owns discovery, browser matrix, retries, deadlines and reporting.
// This process only loads user JS/TS and invokes a selected callback with fixtures.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import { createRequire, registerHooks } from 'node:module';
import { resolve as resolvePath, dirname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  registry,
  listTitles,
  SkipSignal,
  runWithTestContext,
  getEffectivePool,
  getScopePool,
  getDeclaredSkip,
  getDeclaredFail,
  getSerialScopes,
  buildTestInfo,
  buildUpstreamFixtures,
} from './test.js';
import { withSelectorScope } from './locators.js';
import { withSoftAssertions } from './expect.js';
import { FixtureRunner } from './fixtures.js';
import * as engines from './index.js';

// Already active in this process. Do not let the relative path leak into user processes.
delete process.env.NODE_COMPILE_CACHE;

const EXIT_SKIPPED = 77;
const EXIT_EXPECTED_FAILURE = 78;
const EXIT_UNEXPECTED_PASS = 79;

const [path, action, title, engine, retry] = process.argv.slice(2);
const specFile = path ? resolvePath(path) : '';
// Upstream CommonJS specs also use these when checking the user's stack frame.
if (process.env.BLOOD_UPSTREAM_REFERENCE && specFile) {
  globalThis.__filename = specFile;
  globalThis.__dirname = dirname(specFile);
}

// Resolve the standard import only inside this child. Never change the user's
// project, node_modules tree, or the upstream reference process.
registerHooks({
  resolve(specifier, context, next) {
    if (process.env.BLOOD_UPSTREAM_URL && context.parentURL?.includes('/.reference/playwright/tests/')) {
      if ((specifier === '../config/browserTest' || specifier === './pageTest') && context.parentURL === pathToFileURL(path).href)
        return {url:new URL('../tools/reference-test.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === 'formidable')
        return next('formidable', {...context,parentURL:new URL('../bench/package.json',import.meta.url).href});
      if (specifier === '../config/utils' || specifier === '../config/errors')
        return {url:new URL(specifier + '.ts',context.parentURL).href,shortCircuit:true};
      if (specifier === 'ws')
        return {url:new URL('../tools/reference-ws.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === '../../packages/playwright-core/lib/coreBundle' || specifier === '../../packages/playwright-core/lib/utilsBundle') {
        const name = specifier.split('/').pop();
        return {url:new URL('../bench/node_modules/playwright-core/lib/' + name + '.js',import.meta.url).href,shortCircuit:true};
      }
    }
    if (specifier === '@playwright/test' || specifier === 'playwright/test')
      return { url: new URL('./test.js', import.meta.url).href, shortCircuit: true };
    if (specifier === 'playwright' || specifier === 'playwright-core')
      return { url: new URL('./index.js', import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});

async function loadSpec() {
  // Loading .cts through the ESM translator gives it a require function
  // which bypasses synchronous resolution hooks in Node 25.
  if (specFile.endsWith('.cts')) createRequire(import.meta.url)(specFile);
  else await import(pathToFileURL(specFile).href);
}

function formatErrors(errors) {
  if (!errors.length) return '';
  if (errors.length === 1) return inspect(errors[0], { depth: 4 }).slice(0, 65536);
  return inspect(new AggregateError(errors, 'Multiple errors'), { depth: 4 }).slice(0, 65536);
}

class WorkerSession {
  constructor(engineName) {
    this.engineName = engineName;
    this.browser = null;
    this.browserLaunchPromise = null;
    this.fixtureRunner = new FixtureRunner();
    this.activeScopes = [];
    this.skippedScopes = new Map();
    this.failedSerialScopes = new Set();

    this.fixtureRunner.setExternal('browserName', engineName);
    this.fixtureRunner.setExternalLoader('browser', () => this.ensureBrowser());
    const upstream = buildUpstreamFixtures(engineName);
    if (upstream) {
      this.fixtureRunner.setExternal('playwright', engines);
      this.fixtureRunner.setExternal('browserType', engines[engineName]);
      this.fixtureRunner.setExternal('trace', 'off');
      for (const [key, value] of Object.entries(upstream)) {
        this.fixtureRunner.setExternal(key, value);
      }
    }
  }

  async ensureBrowser() {
    if (this.browser) return this.browser;
    if (!this.browserLaunchPromise) {
      const launcher = engines[this.engineName];
      if (!launcher) throw new Error(`Unknown browser engine: ${this.engineName}`);
      this.browserLaunchPromise = launcher.launch().then(browser => {
        this.browser = browser;
        return browser;
      });
    }
    return this.browserLaunchPromise;
  }

  async closeActiveScopes(targetCount, info, teardownErrors) {
    const hookInfo = info ?? {
      title: '',
      titlePath: [],
      file: specFile,
      retry: 0,
      annotations: [],
      tags: [],
      attachments: [],
      project: { name: this.engineName, use: {} },
      config: {},
      workerIndex: Number(process.env.TEST_WORKER_INDEX || 0),
      parallelIndex: 0,
      repeatEachIndex: 0,
      attach(name, options = {}) { this.attachments.push({ name, ...options }); },
    };
    while (this.activeScopes.length > targetCount) {
      const scope = this.activeScopes.pop();
      this.skippedScopes.delete(scope.id);
      const scopesUpTo = [...this.activeScopes, scope];
      for (const hook of scope.afterAll) {
        const hookPool = getScopePool(hook.pool, scopesUpTo);
        try {
          const hookArgs = await this.fixtureRunner.resolveFor(hookPool, hook.deps, {
            scope: 'worker',
            hookName: 'afterAll',
            info: hookInfo,
          });
          await runWithTestContext({ info: hookInfo, steps: [] }, () => hook.fn(hookArgs, hookInfo));
        } catch (error) {
          if (!(error instanceof SkipSignal)) {
            teardownErrors.push(error);
          }
        }
      }
    }
  }

  async shutdown(info = undefined) {
    const errors = [];
    await this.closeActiveScopes(0, info, errors);
    errors.push(...await this.fixtureRunner.teardownScope('worker'));
    if (this.browser) {
      try {
        await this.browser.close();
      } catch (error) {
        errors.push(error);
      }
      this.browser = null;
      this.browserLaunchPromise = null;
    }
    if (this.servers) {
      try { await this.servers.stop(); } catch (e) { errors.push(e); }
      this.servers = undefined;
    }
    for (const dir of this.outputDirs || []) rmSync(dir,{recursive:true,force:true});
    this.outputDirs = [];
    return errors;
  }

  invoke(...args) {
    return withSelectorScope(() => this.runCase(...args));
  }

  async runCase(testTitle, testRetry, { singleRun = false } = {}) {
    const entry = registry.get(testTitle);
    if (!entry) throw new Error('Test changed since discovery: ' + testTitle);

    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      if (!this.servers) {
        this.servers = await (await import('../tools/reference-server.mjs')).createServers();
        this.fixtureRunner.setExternal('server',this.servers.server);
        this.fixtureRunner.setExternal('httpsServer',this.servers.httpsServer);
      }
      this.servers.reset();
    }
    const pool = getEffectivePool(entry);
    const info = buildTestInfo(entry, {
      title: testTitle,
      retry: testRetry,
      file: specFile,
      browserName: this.engineName,
    });
    // Allocate on first use. Each worker and retry owns a unique directory.
    // Only the conformance harness produces disposable, temporary files.
    let output;
    Object.defineProperty(info, 'outputDir', {get: () => info.outputPath()});
    info.outputPath = (...segments) => {
      if (!output) {
        if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
          output = mkdtempSync(resolvePath(tmpdir(), 'blood-reference-'));
          (this.outputDirs ??= []).push(output);
        } else {
          const root = resolvePath('test-results');
          mkdirSync(root, {recursive:true});
          const label = testTitle.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80);
          output = mkdtempSync(resolvePath(root, label + '-' + this.engineName + '-' + info.retry + '-'));
        }
      }
      const file = resolvePath(output, ...segments);
      if (file !== output && !file.startsWith(output + sep)) throw Error('Path must be inside the test output directory');
      return file;
    };
    if (getDeclaredFail(entry)) {
      info.annotations.push({ type: 'fail' });
    }

    // Declared skip / fixme / static skip modifier: do not launch browser or run hooks.
    const declaredSkip = getDeclaredSkip(entry);
    if (declaredSkip) {
      const annotation = declaredSkip.description !== undefined
        ? { type: declaredSkip.kind, description: declaredSkip.description }
        : { type: declaredSkip.kind };
      info.annotations.push(annotation);
      info.expectedStatus = 'skipped';
      info.status = 'skipped';
      info.duration = Date.now() - info._startedAt;
      if (singleRun) {
        const shutdownErrors = await this.shutdown(info);
        if (shutdownErrors.length > 0) {
          return { ok: false, errors: shutdownErrors };
        }
      }
      return { ok: true, status: 'skipped', errors: [] };
    }

    for (const serialScope of getSerialScopes(entry)) {
      if (this.failedSerialScopes.has(serialScope.id)) {
        info.annotations.push({
          type: 'skip',
          description: 'Skipped because a previous test in serial group failed',
        });
        info.expectedStatus = 'skipped';
        info.status = 'skipped';
        info.duration = Date.now() - info._startedAt;
        return { ok: true, status: 'skipped', errors: [] };
      }
    }

    const setupErrors = [];
    const teardownErrors = [];
    let bodyError = null;
    let skipped = false;
    let ranBeforeEachOrBody = false;

    const workerChanged = this.fixtureRunner.hasWorkerSignatureChanged(pool);
    let common = 0;
    if (!workerChanged) {
      while (
        common < this.activeScopes.length &&
        common < entry.scopes.length &&
        this.activeScopes[common].id === entry.scopes[common].id
      ) {
        common++;
      }
    }

    if (common < this.activeScopes.length) {
      await this.closeActiveScopes(common, info, teardownErrors);
    }
    if (workerChanged) {
      teardownErrors.push(...await this.fixtureRunner.teardownScope('worker'));
    }

    // Check if an active ancestor scope was already skipped by its beforeAll.
    for (let i = 0; i < common; i++) {
      const skipInfo = this.skippedScopes.get(entry.scopes[i].id);
      if (skipInfo) {
        const annotation = skipInfo.description !== undefined
          ? { type: skipInfo.kind, description: skipInfo.description }
          : { type: skipInfo.kind };
        info.annotations.push(annotation);
        info.expectedStatus = 'skipped';
        info.status = 'skipped';
        skipped = true;
        break;
      }
    }

    // Apply static non-skip modifiers (fail, slow).
    if (!skipped && teardownErrors.length === 0) {
      for (const scope of entry.scopes) {
        for (const mod of scope.modifiers) {
          if (typeof mod.condition === 'function') continue;
          if (!mod.condition) continue;
          if (mod.type === 'fail') {
            info.annotations.push(mod.description !== undefined ? { type: 'fail', description: mod.description } : { type: 'fail' });
            info.expectedStatus = 'failed';
          } else if (mod.type === 'slow' && !info._slow) {
            info._slow = true;
            info.timeout = info.timeout * 3;
            info.annotations.push(mod.description !== undefined ? { type: 'slow', description: mod.description } : { type: 'slow' });
          }
        }
      }
    }

    const runCtx = { info, steps: [] };
    try {
      await runWithTestContext(runCtx, async () => {
        // Set up worker-scoped auto fixtures and run beforeAll for newly entered scopes.
        if (!skipped && teardownErrors.length === 0) {
          try {
            await this.fixtureRunner.setupWorkerAuto(pool, info);
          } catch (error) {
            setupErrors.push(error);
          }
        }

        if (!skipped && setupErrors.length === 0 && teardownErrors.length === 0) {
          for (let i = common; i < entry.scopes.length; i++) {
            const scope = entry.scopes[i];
            this.activeScopes.push(scope);
            const scopesUpTo = entry.scopes.slice(0, i + 1);
            for (const hook of scope.beforeAll) {
              const hookPool = getScopePool(hook.pool, scopesUpTo);
              let hookArgs;
              try {
                hookArgs = await this.fixtureRunner.resolveFor(hookPool, hook.deps, {
                  scope: 'worker',
                  hookName: 'beforeAll',
                  info,
                });
              } catch (error) {
                setupErrors.push(error);
                break;
              }
              try {
                await hook.fn(hookArgs, info);
              } catch (error) {
                if (error instanceof SkipSignal) {
                  this.skippedScopes.set(scope.id, { kind: error.kind, description: error.description });
                  skipped = true;
                  break;
                }
                setupErrors.push(error);
                break;
              }
            }
            if (skipped || setupErrors.length > 0) break;
          }
        }

        // Evaluate function-based describe modifiers (e.g. test.skip(({ browserName }) => ...)).
        if (!skipped && setupErrors.length === 0 && teardownErrors.length === 0) {
          for (const scope of entry.scopes) {
            for (const mod of scope.modifiers) {
              if (typeof mod.condition !== 'function') continue;
              let matched;
              try {
                const modArgs = await this.fixtureRunner.resolveFor(pool, mod.deps || [], {
                  scope: 'test',
                  info,
                });
                matched = Boolean(await mod.condition(modArgs));
              } catch (error) {
                setupErrors.push(error);
                break;
              }
              if (!matched) continue;
              const annotation = mod.description !== undefined
                ? { type: mod.type, description: mod.description }
                : { type: mod.type };
              info.annotations.push(annotation);
              if (mod.type === 'skip' || mod.type === 'fixme') {
                info.expectedStatus = 'skipped';
                skipped = true;
                break;
              } else if (mod.type === 'fail') {
                info.expectedStatus = 'failed';
              } else if (mod.type === 'slow' && !info._slow) {
                info._slow = true;
                info.timeout = info.timeout * 3;
              }
            }
            if (skipped || setupErrors.length > 0) break;
          }
        }

        // Set up test-scoped auto fixtures.
        if (!skipped && setupErrors.length === 0 && teardownErrors.length === 0) {
          try {
            await this.fixtureRunner.setupTestAuto(pool, info);
          } catch (error) {
            setupErrors.push(error);
          }
        }

        // Run beforeEach hooks and test callback under soft assertion tracking.
        if (!skipped && setupErrors.length === 0 && teardownErrors.length === 0) {
          ranBeforeEachOrBody = true;
          let softFailure = null;
          try {
            await withSoftAssertions(async () => {
              for (let i = 0; i < entry.scopes.length; i++) {
                const scope = entry.scopes[i];
                const scopesUpTo = entry.scopes.slice(0, i + 1);
                for (const hook of scope.beforeEach) {
                  const hookPool = getScopePool(hook.pool, scopesUpTo);
                  let hookArgs;
                  try {
                    hookArgs = await this.fixtureRunner.resolveFor(hookPool, hook.deps, {
                      scope: 'test',
                      hookName: 'beforeEach',
                      info,
                    });
                  } catch (error) {
                    setupErrors.push(error);
                    return;
                  }
                  try {
                    await hook.fn(hookArgs, info);
                  } catch (error) {
                    if (error instanceof SkipSignal) {
                      skipped = true;
                      return;
                    }
                    setupErrors.push(error);
                    return;
                  }
                }
              }

              let testArgs;
              try {
                testArgs = await this.fixtureRunner.resolveFor(pool, entry.deps, {
                  scope: 'test',
                  info,
                });
              } catch (error) {
                setupErrors.push(error);
                return;
              }

              try {
                await entry.callback(testArgs, info);
              } catch (error) {
                if (error instanceof SkipSignal) {
                  skipped = true;
                } else {
                  bodyError = error;
                }
              }
            });
          } catch (error) {
            softFailure = error;
          }

          if (softFailure) {
            if (setupErrors.length > 0) {
              setupErrors.push(softFailure);
            } else if (!skipped) {
              if (bodyError) {
                info.errors.push(softFailure);
              } else {
                bodyError = softFailure;
              }
            }
          }
        }
      });
    } finally {
      // Run afterEach hooks in inner-to-outer scope order, FIFO within each scope.
      if (ranBeforeEachOrBody) {
        try {
          await runWithTestContext(runCtx, () =>
            withSoftAssertions(async () => {
              for (let i = entry.scopes.length - 1; i >= 0; i--) {
                const scope = entry.scopes[i];
                const scopesUpTo = entry.scopes.slice(0, i + 1);
                for (const hook of scope.afterEach) {
                  const hookPool = getScopePool(hook.pool, scopesUpTo);
                  try {
                    const hookArgs = await this.fixtureRunner.resolveFor(hookPool, hook.deps, {
                      scope: 'test',
                      hookName: 'afterEach',
                      info,
                    });
                    await hook.fn(hookArgs, info);
                  } catch (error) {
                    if (!(error instanceof SkipSignal)) {
                      teardownErrors.push(error);
                    }
                  }
                }
              }
            })
          );
        } catch (error) {
          teardownErrors.push(error);
        }
      }

      // Tear down test-scoped fixtures in reverse dependency order.
      teardownErrors.push(...await this.fixtureRunner.teardownScope('test'));

      // Close any leftover contexts created manually on the shared browser.
      if (this.browser && this.browser.isConnected()) {
        for (const owned of this.browser.contexts()) {
          try {
            await owned.close();
          } catch (error) {
            teardownErrors.push(error);
          }
        }
      }

      // In single-run mode, tear down afterAll hooks, worker fixtures, and browser now
      // so teardown failures affect the single-run exit code.
      if (singleRun) {
        teardownErrors.push(...await this.shutdown(info));
      }
    }

    info.duration = Date.now() - info._startedAt;

    // Genuine setup or teardown failures can never be hidden by skip or expected failure.
    if (setupErrors.length > 0 || teardownErrors.length > 0) {
      const allErrors = [
        ...setupErrors,
        ...(bodyError ? [bodyError] : []),
        ...teardownErrors,
      ];
      info.status = 'failed';
      info.errors = [...allErrors, ...info.errors];
      info.error = allErrors[0];
      for (const serialScope of getSerialScopes(entry)) {
        this.failedSerialScopes.add(serialScope.id);
      }
      return { ok: false, errors: allErrors };
    }

    if (skipped) {
      info.status = 'skipped';
      return { ok: true, status: 'skipped', errors: [] };
    }

    if (info.expectedStatus === 'failed') {
      if (bodyError) {
        info.status = 'failed';
        info.errors = [bodyError, ...info.errors];
        info.error = bodyError;
        return { ok: true, status: 'expectedFailure', errors: [bodyError] };
      }
      const unexpectedPass = new Error(`Expected test "${testTitle}" to fail, but it passed`);
      info.status = 'passed';
      info.errors = [unexpectedPass];
      info.error = unexpectedPass;
      for (const serialScope of getSerialScopes(entry)) {
        this.failedSerialScopes.add(serialScope.id);
      }
      return { ok: false, status: 'unexpectedPass', errors: [unexpectedPass] };
    }

    if (bodyError) {
      info.status = 'failed';
      info.errors = [bodyError, ...info.errors];
      info.error = bodyError;
      for (const serialScope of getSerialScopes(entry)) {
        this.failedSerialScopes.add(serialScope.id);
      }
      return { ok: false, errors: [bodyError] };
    }

    info.status = 'passed';
    return { ok: true, errors: [] };
  }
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
      if (!current) {
        return stream === 'stderr'
          ? original(chunk, encoding, callback)
          : process.stderr.write(chunk, encoding, callback);
      }
      if (current[stream].length < 262144) {
        current[stream] += String(chunk).slice(0, 262144 - current[stream].length);
      }
      const done = typeof encoding === 'function' ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    };
  }
  await loadSpec();
  const session = new WorkerSession(engine);
  try {
    const inputs = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of inputs) {
      const { title: testTitle, retry: testRetry } = JSON.parse(line);
      const output = { title: testTitle, retry: testRetry, ok: true, stdout: '', stderr: '' };
      try {
        const result = await logs.run(output, () => session.invoke(testTitle, testRetry));
        if (session.browser && !session.browser.isConnected()) {
          throw new Error('A reused test closed the shared browser');
        }
        output.ok = result.ok;
        if (result.status) output.status = result.status;
        if (result.errors.length > 0) {
          output.stderr += formatErrors(result.errors);
        }
      } catch (err) {
        output.ok = false;
        output.stderr += inspect(err, { depth: 4 }).slice(0, 65536);
      }
      write(JSON.stringify(output) + '\n');
      if (!output.ok) break;
    }
  } finally {
    const shutdownErrors = await session.shutdown();
    if (shutdownErrors.length > 0) {
      process.stderr.write(formatErrors(shutdownErrors) + '\n');
      process.exitCode = 1;
    }
  }
}

if (action === 'serve') {
  await serve();
} else {
  if (action === 'list') console.log = console.error;
  await loadSpec();
  if (action === 'list') {
    process.stdout.write(JSON.stringify(listTitles()));
  } else {
    const session = new WorkerSession(engine);
    let result;
    try {
      result = await session.invoke(title, retry, { singleRun: true });
    } catch (error) {
      const shutdownErrors = await session.shutdown();
      const allErrors = [error, ...shutdownErrors];
      process.stderr.write(formatErrors(allErrors) + '\n');
      process.exit(1);
    }
    if (result.errors.length > 0) {
      process.stderr.write(formatErrors(result.errors) + '\n');
    }
    if (result.status === 'skipped') {
      process.exitCode = EXIT_SKIPPED;
    } else if (result.status === 'expectedFailure') {
      process.exitCode = EXIT_EXPECTED_FAILURE;
    } else if (result.status === 'unexpectedPass') {
      process.exitCode = EXIT_UNEXPECTED_PASS;
    } else if (!result.ok) {
      process.exitCode = 1;
    }
  }
}
