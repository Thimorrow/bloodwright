import { uiCapture, installUIWorker } from './reference-ui-live.mjs';
import { coverageReport, errorContext, forceTrace, ignoredFixtureVariable, mergeTraces, writeLastRun } from './reference-artifacts.mjs';
import { beginWebServers } from './reference-web-server.mjs';
import { affected, changedFiles, gitFixture } from './reference-only-changed.mjs';
// Trusted, audited local tests/playwright-test fixtures only. Like a
// normal spec, a config or helper is executable Node code. This is not a sandbox.
import { followAttempts } from '../client/report-live.mjs';
import { interactive, interactiveProcess } from './reference-live.mjs';
import { initialWatchOptions, runWatchLoop } from './reference-watch.mjs';
import { failureOutput, failureReport, flag, onlyFailures } from '../client/report-filter.mjs';
import { perfettoPath, writePerfetto } from '../client/report-perfetto.mjs';
import { attachmentPaths, writeHTML } from './reference-reporter-html.mjs';
import { artifacts, captureForks } from './reference-worker.mjs';
import { fork, spawn, spawnSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { Console } from 'node:console';
import { appendFileSync, closeSync, openSync, readdirSync, readSync, realpathSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire, register, registerHooks } from 'node:module';
import { cpus, tmpdir } from 'node:os';
import { browserEnvironment, toolPath } from './reference-browsers.mjs';
import { dirname, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getCallSites, inspect, stripVTControlCharacters as stripAnsi } from 'node:util';
import { CallbackTimeout } from '../client/test-clock.js';
import { executePhase, normalizedRetries, retriesFor, shuffleSeed, workerPoolKey } from './reference-inline-run.mjs';
import { clearCache, takeCacheDir, updateCache } from './reference-cache.mjs';
import { projectFiles } from '../client/project-files.mjs';
import { snapshotSettings, updateModes } from '../client/project-plan.mjs';
import { loadProjectModule, projectResolver } from '../client/project-resolver.mjs';
import { transformModule } from '../client/module-transform.mjs';
import { fixtureProblems } from '../client/fixture-validation.js';
import { testId } from '../client/project-results.mjs';
import { applyRebaselines, sourceMethods } from '../client/snapshot-source.js';
import { captures } from '../client/project-artifacts.mjs';
import { attemptDirectory } from '../client/test-artifacts.js';
import { configSession, sendResult, serveSetup } from './reference-setup.mjs';
import { codeFrame, diagnostics, diagnosticText, originalLocation } from './reference-diagnostics.mjs';
import { cases, writeBlob, mergeBlobs, mergeArguments, takeBlobEnv } from './reference-blob.mjs';
import { junit } from './reference-junit.mjs';
import { githubOutput } from './reference-github.mjs';
import { terminalOutput } from './reference-terminal.mjs';
import { reportProject, reportTargets } from './reference-inline-report.mjs';
import { projectGraph, selectProjects } from './reference-inline-groups.mjs';
import { test as base, expect, registry, getActiveTestContext, runWithTestContext, getDeclaredFail, getDeclaredSkip, declaredAnnotations, declaredLocks, getEffectivePool } from '../client/test.js';
export { expect };
export { stripAnsi };

const root = fileURLToPath(new URL('../', import.meta.url));
const bench = join(root, 'bench/node_modules');
const require = createRequire(import.meta.url);
const extensions = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs'];

function local(dir, name) {
  let path = resolve(dir, name);
  // Node canonicalizes module paths on macOS, where /var maps to
  // /private/var. Keep the fixture spelling for testInfo and the report.
  if (path !== dir && !path.startsWith(dir + sep)) {
    const root = realpathSync(dir);
    if (path === root || path.startsWith(root + sep)) path = resolve(dir, relative(root, path));
  }
  if (path !== dir && !path.startsWith(dir + sep)) throw Error('Inline path outside project: ' + name);
  for (let part = path; part !== dir; part = dirname(part)) {
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink())
      throw Error('Inline symlink: ' + name);
  }
  return path;
}

const hostEnvironment = {...process.env};

export function writeFiles(info, files, initial = false) {
  const dir = info.outputPath();
  const inputs = { ...files };
  if (initial && !Object.keys(files).some(key => key.endsWith('package.json')))
    inputs['package.json'] = '{"name":"test-project"}';
  if (initial && !Object.keys(files).some(key => /[jt]sconfig\.json$/.test(key)))
    inputs['tsconfig.json'] = '{}';
  for (const [name, data] of Object.entries(inputs)) {
    if (data === undefined) continue;
    const path = local(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data);
  }
  return dir;
}

export function parseTestRunnerOutput(rawOutput) {
  const output = stripAnsi(rawOutput);
  const summary = {passed:0, failed:0, flaky:0, skipped:0, interrupted:0, didNotRun:0};
  for (const [, total, status] of output.matchAll(/(\d+) (passed|failed|flaky|skipped|interrupted|did not run)\b/g))
    summary[status === 'did not run' ? 'didNotRun' : status] += Number(total);
  const outputLines = output.split('\n').filter(line => line.startsWith('%%')).map(line => line.slice(2).trim());
  return {...summary, output, rawOutput, outputLines};
}

// The specs only use these to create their input images.
const image = () => require(join(bench, 'playwright-core/lib/utilsBundle')).PNG;
export function createImage(width, height, r = 0, g = 0, b = 0, a = 255) {
  const PNG = image(), png = new PNG({width, height});
  for (let i = 0; i < width * height; ++i) png.data.set([r, g, b, a], i * 4);
  return PNG.sync.write(png);
}
export const createWhiteImage = (width, height) => createImage(width, height, 255, 255, 255);
export function createWebpImage(...args) {
  const {width, height, data} = image().sync.read(createImage(...args));
  return require(join(bench, 'playwright-core/lib/coreBundle.js')).utils.encodeWebp({width, height, data}, {lossless:true});
}
export function paintBlackPixels(buffer, count) {
  const PNG = image(), png = PNG.sync.read(buffer);
  for (let i = 0; i < count; ++i) png.data.fill(0, i * 4, i * 4 + 3);
  return PNG.sync.write(png);
}

export const countTimes = (text, part) => part ? text.split(part).length - 1 : 0;

function command(file, args, cwd, project, configEnv = {}, timeout = 20000) {
  const env = { ...configEnv, PATH: toolPath, HOME: cwd, TMPDIR: cwd, NODE_NO_WARNINGS: '1' };
  if (process.platform === 'win32') Object.assign(env, {
    SystemRoot:process.env.SystemRoot, TEMP:cwd, TMP:cwd,
    BLOOD_WINDOWS_HOST:join(root, 'client/windows-host.mjs'),
  });
  if (project) {
    env.BLOOD_INLINE_PROJECT = project;
    // The host runs from a disposable fixture directory. Use our own build
    // and the pinned local browser, never an executable supplied by a spec.
    env.BLOOD_DRIVER = join(root, 'form-test');
    // Keep the clean child environment, including only the browser path
    // resolved by the parent for tests that actually request a page.
    Object.assign(env, browserEnvironment());
  }
  const result = spawnSync(file, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 << 20 });
  if (result.error) throw result.error;
  if (result.signal) throw Error('Inline child terminated by ' + result.signal);
  return result;
}

function typecheck(info, files) {
  const cwd = writeFiles(info, files);
  // Reference fixtures use TS 6. The standalone inline regression suite
  // also runs in CI with only the benchmark dependencies (TS 5).
  const reference = join(root, 'tools/reference-deps/node_modules/typescript');
  const supplied = files['tsconfig.json'];
  const compiler = lstatSync(reference, { throwIfNoEntry: false }) ? reference : join(bench, 'typescript');
  const options = supplied ? require(join(bench, 'json5')).parse(supplied).compilerOptions : {};
  const defaults = {
    target: 'ESNext', module: 'commonjs', moduleResolution: 'node', strict: true,
    esModuleInterop: true, rootDir: '.', lib: ['esnext', 'dom', 'DOM.Iterable'],
    skipLibCheck: true,
    ...(compiler === reference ? { ignoreDeprecations: '6.0' } : {}),
  };
  const tsconfig = {
    ...(supplied ? { extends: './tsconfig.json' } : {}),
    compilerOptions: {
      ...(supplied ? {} : defaults),
      noEmit: true,
      types: options?.types ?? ['node'],
      typeRoots: options?.typeRoots ?? [join(bench, '@types')],
      paths: {
        ...options?.paths,
        '@playwright/test': [join(root, 'client/test.d.ts')],
        '@playwright/test/reporter': [join(root, 'client/test.d.ts')],
      },
    },
  };
  writeFiles(info, { 'tsconfig.blood.json': JSON.stringify(tsconfig) });
  const result = command(process.execPath, [join(compiler, 'bin/tsc'), '-p', 'tsconfig.blood.json'], cwd);
  return { exitCode: result.status, output: result.stdout + result.stderr };
}

export const cliCommand = [process.execPath, join(root, 'tools/reference-reporter-cli.mjs')];

const activeServers = new Set();
export const test = base.extend({
  childProcess: async ({}, use, info) => {
    if (info.file?.endsWith('/playwright.reuse.browser.spec.ts')) {
      const {commonFixtures} = await import('../.reference/playwright/tests/config/commonFixtures.ts');
      return commonFixtures.childProcess({}, use, info);
    }
    const children = [];
    try {
      await use(({command, cwd}) => {
        if (command[0] !== cliCommand[0] || command[1] !== cliCommand[1] || command[2] !== 'show-report')
          throw Error('Unsupported inline child command');
        const dir = local(info.outputPath(), cwd);
        const child = interactiveProcess(cliCommand[1], ['show-report', local(dir, command[3]), ...command.slice(4)],
          {cwd:dir, env:{HOME:dir, TMPDIR:dir}});
        children.push(child);
        return child;
      });
    } finally { await Promise.all(children.map(child => child.dispose())); }
  },
  findFreePort: async ({}, use) => use(async () => {
    const { createServer } = await import('node:net');
    const server = createServer();
    await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
    const {port} = server.address();
    await new Promise(done => server.close(done));
    return port;
  }),
  startCLICommand: async ({}, use, info) => {
    const children = [];
    try {
      await use(async (files, name, args = [], options = {}, env = {}) => {
        if (name !== 'test-server' || args.length || Object.keys(options).length)
          throw Error('Unsupported inline CLI command: ' + name);
        const dir = writeFiles(info, files);
        const { serveTests } = await import('./reference-inline-server.mjs');
        const child = interactive(io => serveTests(dir, prepareInlineArgs({}, env, {}).fixtureEnv, io));
        children.push(child);
        child.kill = child.dispose;
        return child;
      });
    } finally { await Promise.all(children.map(child => child.dispose())); }
  },
  _testServers: [async ({}, use) => {
    const servers = await (await import('./reference-server.mjs')).createServers();
    activeServers.add(servers);
    try { await use(servers); }
    finally { activeServers.delete(servers); await servers.stop(); }
  }, {scope:'worker'}],
  server: [async ({_testServers}, use) => use(_testServers.server), {scope:'worker'}],
  httpsServer: [async ({_testServers}, use) => use(_testServers.httpsServer), {scope:'worker'}],
  _resetInlineServers: [async ({}, use) => {
    try { await use(); } finally { for (const servers of activeServers) servers.reset(); }
  }, {auto:true}],
  runInlineTest: async ({ useIntermediateMergeReport }, use, info) => {
    await use((files, params, env, options) => runInlineTest(info, files, params, env, options, useIntermediateMergeReport));
  },
  runWatchTest: async ({ interactWithTestRunner }, use) => {
    await use((files, params, env, options) => interactWithTestRunner(files, {...params, watch:true}, env, options));
  },
  interactWithTestRunner: async ({}, use, info) => {
    const children = [];
    try {
      await use((files, params, env, options) => {
        if (params?.reporter === 'failures' || (params?.watch && params['only-changed'])) {
          const child = interactive(live => runInlineTest(info, files, params, env, options, false, {live}));
          children.push(child);
          return child;
        }
        const child = startInteractiveTest(info, files, params, env, options);
        children.push(child);
        return child;
      });
    } finally { await Promise.all(children.map(child => child.dispose())); }
  },
  mergeReports: async ({}, use, info) => {
    await use((folder, env, options = {}) => {
      const args = options.additionalArgs ?? [];
      return runInlineTest(info, {}, mergeArguments(args), env, {cwd:options.cwd}, false, {folder});
    });
  },
  runCLICommand: async ({}, use, info) => use(async (files, name, args) => {
    writeFiles(info, files, true);
    return clearCache(info.outputPath(), name, args);
  }),
  writeFiles: async ({}, use, info) => use(async files => {
    const dir = writeFiles(info, files);
    if (!Object.keys(files).some(k => k.startsWith('node_modules/')) &&
        Object.values(files).some(v => typeof v === 'string' && v.includes('@playwright/test'))) {
      const pkg = join(dir, 'node_modules/@playwright/test');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'package.json'), '{"name":"@playwright/test","type":"module","exports":"./index.mjs"}');
      writeFileSync(join(pkg, 'index.mjs'),
        'process.env.BLOOD_DRIVER ??= ' + JSON.stringify(join(root, 'form-test')) + ';\n' +
        'export * from ' + JSON.stringify(new URL('../client/test.js', import.meta.url).href) + ';\n');
    }
    return dir;
  }),
  git: async ({}, use, info) => use(gitFixture(info.outputPath())),
  deleteFile: async ({}, use, info) => use(async file => unlinkSync(local(info.outputPath(), file))),
  runTSC: async ({}, use, info) => use(async files => typecheck(info, files)),
  nodeVersion: [async ({}, use) => {
    const [major, minor, patch] = process.versions.node.split('.').map(Number);
    await use({ major, minor, patch });
  }, { scope: 'worker' }],
  useIntermediateMergeReport: false,
});

// A nested .only may intentionally remove a statically skipped test. Keep
// its real declaration for metadata assertions, separate from executed tests.
const focusExclusions = new WeakMap();

export function expectTestHelper({ report }) {
  const tests = [];
  function visit(suite) {
    for (const spec of suite.specs) tests.push(spec);
    suite.suites.forEach(visit);
  }
  report.suites.forEach(visit);
  return (title, expectedStatus, status, annotations) => {
    const matches = tests.filter(spec => spec.title === title).flatMap(spec => spec.tests);
    if (!matches.length) {
      const dropped = focusExclusions.get(report)?.filter(item => item.parts.at(-1) === title) ?? [];
      expect(dropped.length).toBeGreaterThan(0);
      expect(status).toBe('skipped');
      for (const item of dropped) {
        expect(item.expectedStatus).toBe('skipped');
        expect(item.expectedStatus).toBe(expectedStatus);
        expect(item.annotations.map(annotation => annotation.type)).toEqual(annotations);
      }
    }
    for (const item of matches) {
      expect(item.expectedStatus).toBe(expectedStatus);
      expect(item.status).toBe(status);
      expect(item.annotations.map(annotation => annotation.type)).toEqual(annotations);
    }
  };
}

const chromiumDiagnostic = /^\[(?:\d+:\d+:)?\d{4}\/\d{6}\.\d+:(?:ERROR|WARNING|INFO):[^\]\n]+\] [^\n]*\n?$/;

// Playwright reports its own deadlines without an error class.
function plainTimeout(data) {
  const prefix = /^Error: (?=Test timeout of |"[\w.]+" (?:hook|modifier) timeout of |Fixture ".+" timeout of |Tearing down ")/;
  return {...data, ...(data.message && {message:data.message.replace(prefix, '')}),
    ...(data.stack && {stack:data.stack.replace(prefix, '').replace(/^(\s+at )async /gm, '$1')})};
}

function modulePath(path) {
  return [path, ...extensions.map(ext => path + ext)].find(file => lstatSync(file, { throwIfNoEntry: false })?.isFile());
}

// Only fixture data is copied BETWEEN generated projects. The host starts
// with a clean environment. Never inherit launch settings or control flags.
function fixtureVariable(name) {
  if (name === 'PW_TEST_CONNECT_WS_ENDPOINT' || name === 'PW_TEST_REUSE_CONTEXT') return true;
  if (name === "reporter") return true; // Lowercase metadata used by the UI test fixture.
  return /^[A-Z][A-Z0-9_]{0,127}$/.test(name) &&
    !/^(?:BLOOD_|NODE_|PW_|PLAYWRIGHT_|LD_|DYLD_|OPENSSL_|TEST_(?:WORKER|PARALLEL)_INDEX|PATH$|HOME$|TMP|SHELL$)/.test(name);
}

function fixtureChanges(initial) {
  const keys = new Set([...Object.keys(initial), ...Object.keys(process.env)]);
  return Object.fromEntries([...keys].filter(key => fixtureVariable(key) && initial[key] !== process.env[key])
    .map(key => [key, process.env[key] ?? null]));
}

function isModuleScope(file) {
  if (/\.m[jt]s$/.test(file)) return true;
  if (/\.c[jt]s$/.test(file)) return false;
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    const manifest = join(folder, 'package.json');
    if (lstatSync(manifest, {throwIfNoEntry:false})?.isFile()) {
      try { return JSON.parse(readFileSync(manifest, 'utf8')).type === 'module'; }
      catch { return false; }
    }
    if (folder === dirname(folder)) return false;
  }
}

// Nested hosts run in the generated project. Node handles erasable TypeScript.
// Use the installed TS compiler for standard decorators, which need lowering.
export function installInlineHost(file) {
  const project = JSON.parse(readFileSync(process.env.BLOOD_INLINE_PROJECT, 'utf8'));
  if (project.serverBase) process.env.PLAYWRIGHT_TEST_BASE_URL = project.serverBase;
  if (project.selected) captureForks();
  const { dir, testDir, name, repeatEachIndex, timeout, outputDir, selected, tags } = project;
  process.chdir(project.cwd ?? dir);
  for (const [key, value] of Object.entries(project.fixtureEnv ?? {})) {
    if (!fixtureVariable(key)) throw Error('Unsupported inline environment key');
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  process.env.PLAYWRIGHT_TEST = '1';
  if (project.buildExternal?.length) process.env.BLOOD_BUILD_EXTERNAL = JSON.stringify(project.buildExternal);
  if (project.uiList) process.env.BLOOD_INLINE_UI_LIST = '1';
  // Assertions run a few frames deep. Keep the user's callers in their stacks.
  Error.stackTraceLimit = 40;
  // Playwright workers emit color over pipes. Each reporter decides whether
  // to strip it. Leave discovery in the caller's color environment.
  if (selected) process.env.FORCE_COLOR = '1';
  process.env.DEBUG_COLORS ??= '1';
  const initial = {...process.env};
  // The host pipes are not TTYs. Keep color formatting independent from
  // whether the parent terminal supports cursor control.
  globalThis.console = new Console({stdout:process.stdout, stderr:process.stderr, colorMode:process.env.FORCE_COLOR !== '0'});
  const prefix = pathToFileURL(realpathSync(dir) + sep).href;
  const permitted = new Set(project.files ?? Object.keys(selected ?? {}));
  const sources = new Map();
  const errors = diagnostics(sources, realpathSync(dir));
  let current, activePool, checkedConfig = false, workerInterrupted = false, artifacts, steps = 0;
  function interrupt() {
    workerInterrupted = true;
    if (!current?.info) return;
    current.info._abortReason = 'Test ended.';
    const clock = current.info._clock;
    if (clock?.running) {
      clock.slot.timeout ||= 1;
      clock.slot.elapsed = clock.slot.timeout + 1;
      clock.running.arm();
    }
  }
  if (project.selected && project.interactive) process.on('SIGINT', interrupt);
  const isBoxed = project.uiJournal && project.selected && installUIWorker(() => current, base);
  let initialized = false, compiledConfig;
  const configURL = project.loaderConfig && pathToFileURL(project.loaderConfig).href;
  async function importModule(path) {
    const url = pathToFileURL(path).href;
    if (project.asyncLoader) {
      try { await import(url + '.esm.preflight'); }
      catch (error) {
        if (process.env.DEBUG?.split(',').includes('pw:test'))
          console.error('Failed to load preflight for ' + path + ': ' + error.message);
      }
    }
    await import(url);
  }
  const rules = entry => normalizedRetries(entry.scopes.findLast(scope => scope.retries !== undefined)?.retries ?? project.retries);
  // The spec host's loader runs before this one and may not delegate, so
  // remember the source of every project module as it is resolved.
  const remember = result => {
    const url = result.url.split('?')[0];
    if (url.startsWith(prefix) && /\.[cm]?[jt]sx?$/.test(url)) {
      const path = fileURLToPath(url);
      if (!sources.has(path) && lstatSync(path, {throwIfNoEntry:false})?.isFile())
        sources.set(path, readFileSync(local(realpathSync(dir), path), 'utf8'));
    }
    return result;
  };
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'colors/safe' && context.parentURL?.startsWith(prefix))
        return {url:pathToFileURL(require.resolve('./reference-deps/node_modules/colors/safe.js')).href, shortCircuit:true};
      if (specifier === 'debug' && context.parentURL?.startsWith(prefix))
        return {url:new URL('./reference-inline-debug.mjs', import.meta.url).href, shortCircuit:true};
      if (specifier === 'playwright/lib/runner' && context.parentURL?.startsWith(prefix))
        return {url:new URL('./reference-web-server.mjs', import.meta.url).href, shortCircuit:true};
      return remember(next(specifier, context));
    },
    load(url, context, next) {
      if (url.startsWith(prefix) && /\.[cm]?[jt]s$/.test(url)) {
        const path = local(realpathSync(dir), fileURLToPath(url));
        sources.set(path, readFileSync(path, 'utf8'));
      }
      if (url.startsWith(prefix) && url.endsWith('.ts')) {
        const source = sources.get(fileURLToPath(url));
        if (/^\s*@\w/m.test(source)) {
          return transformModule(require(join(bench, 'typescript')), url, source);
        }
      }
      return next(url, context);
    },
  });
  // Some JS specs mix ES imports and require(). Real ES modules have no require.
  const enter = path => {
    if (isModuleScope(path)) delete globalThis.require;
    else globalThis.require = createRequire(path);
    globalThis.__filename = realpathSync(path);
    globalThis.__dirname = dirname(globalThis.__filename);
  };
  enter(file);
  const allTags = entry => [...tags, ...[...entry.scopes, entry].flatMap(item =>
    [...(item.title.match(/@\S+/g) ?? []), ...item.tags])];
  return {
    interrupt,
    recordLoadError(error, registry) {
      if (error.duplicates) {
        const name = relative(project.cwd ?? dir, file);
        const source = readFileSync(local(dir, file), 'utf8');
        error.stack = error.duplicates.map(({title, first, second}) =>
          'Error: duplicate test title "' + title + '", first declared in ' + name + ':' + first?.line +
          '\n\n   at ' + name + ':' + second.line + '\n\n' + codeFrame(source, second)).join('\n\n');
        return false;
      }
      if (!project.uiList || !registry.size) return false;
      const duplicate = /^Empty, invalid or duplicate test: (.+)$/.exec(error.message);
      if (!duplicate) return false;
      const site = registry.get(duplicate[1])?.location;
      const message = 'Error: duplicate test title "' + duplicate[1] + '", first declared in ' + relative(project.testDir, file) + ':' + site?.line;
      appendFileSync(project.events, JSON.stringify({discovery:{path:file,error:message + '\n' + error.stack}}) + '\n');
      return true;
    },
    asyncLoader: project.asyncLoader,
    loadConfigModule(url, context) {
      // The config must be compiled before its build.external rules apply.
      // Cache the preflight compilation, but execute the module only on import.
      if (!configURL || (url !== configURL && url !== configURL + '.esm.preflight')) return;
      compiledConfig ??= transformModule(require(join(bench, 'typescript')), configURL,
        readFileSync(project.loaderConfig, 'utf8'), context);
      return url === configURL ? compiledConfig : {format:'module', source:'', shortCircuit:true};
    },
    async loadModule(path) {
      if (!initialized) {
        initialized = true;
        if (project.loaderImport) await import(pathToFileURL(local(dir, project.loaderImport)).href);
        if (project.asyncLoader) register('./reference-inline-loader.mjs', import.meta.url);
        if (project.loaderConfig) await importModule(project.loaderConfig);
      }
      if ((!project.loaderConfig && !project.asyncLoader) || !isModuleScope(path)) return false;
      await importModule(path);
      return true;
    },
    configFile: project.configFile,
    tsconfig: project.tsconfig,
    use: project.use,
    debug: project.debug,
    selectFile(path) {
      if (!permitted.has(path)) throw Error('File outside inline selection');
      file = local(dir, path);
      enter(file);
    },
    log(stream, data, encoding, inAttempt = false) {
      const bytes = typeof data === 'string' ? Buffer.from(data, typeof encoding === 'string' ? encoding : 'utf8') : Buffer.from(data);
      // Playwright shows the browser's own diagnostics only under DEBUG.
      if (stream === 'stderr' && chromiumDiagnostic.test(bytes.toString())) return;
      if (project.events && !project.quiet)
        appendFileSync(project.events, JSON.stringify({stream, inAttempt, text:bytes.subarray(0, 262144).toString()}) + '\n');
      if (!inAttempt || !current) return;
      const available = 262144 - current.bytes[stream];
      if (available <= 0) return;
      const chunk = bytes.subarray(0, available);
      current.bytes[stream] += chunk.length;
      current.uiLog?.(chunk.toString());
      current.stdio[stream].push(isUtf8(chunk) ? {text:chunk.toString()} : {buffer:chunk.toString('base64')});
    },
    retryLimit(errors) { return current.info._hasNonRetriableError ? 0 : retriesFor(current.retries, errors); },
    titles(registry) {
      if (selected) {
        const titles = selected[file];
        if (!titles || titles.some(title => !registry.has(title))) throw Error('Inline selection changed: ' + file);
        return titles;
      }
      // The list protocol accepts strings. Encode discovery metadata in the
      // catalog only. Every actual attempt is addressed by its original title.
      if (process.env.NODE_OPTIONS && process.env.NODE_OPTIONS !== initial.NODE_OPTIONS) {
        const match = /^--require\s+(?:"((?:\\.|[^"\\])+)"|'([^']+)'|(\S+))$/.exec(process.env.NODE_OPTIONS.trim());
        if (match) {
          const raw = match[1] ? match[1].replace(/\\(.)/g, '$1') : (match[2] ?? match[3]);
          try {
            const safe = local(dir, resolve(dir, raw));
            if (lstatSync(safe, { throwIfNoEntry: false })?.isFile())
              appendFileSync(project.events, JSON.stringify({discoveryPreload:safe}) + '\n');
          } catch {}
        }
      }
      const problems = new Set();
      for (const entry of registry.values()) {
        const pool = getEffectivePool(entry, project.use);
        for (const error of fixtureProblems(pool, entry, file, project.use)) problems.add(error);
      }
      if (problems.size) throw Error([...problems].join('\n'));
      return [...registry.values()].map(entry => {
        const parts = [...entry.scopes.filter(scope => scope.title), entry];
        if (allTags(entry).some(tag => !tag.startsWith('@'))) throw Error("Tag must start with '@'");
        // A project cannot switch workers inside a suite. Validate when
        // constructing its catalog, before any body or hook is started.
        for (const scope of entry.scopes.slice(1)) {
          for (const options of scope.useOverrides) {
            for (const name of Object.keys(options)) {
              if (entry.pool.get(name)?.scope === 'worker')
                throw Error('Cannot use({ ' + name + ' }) in a describe group, because it forces a new worker.\n' +
                  'Make it top-level in the test file or put in the configuration file.\n' + inspect(options));
            }
          }
        }
        const skip = getDeclaredSkip(entry);
        const fail = getDeclaredFail(entry);
        return JSON.stringify({
          title: entry.fullTitle, parts: parts.map(item => item.title), declarationFile:entry.declarationFile,
          workerPool: workerPoolKey(getEffectivePool(entry, project.use)),
          scopes: entry.scopes.map(scope => scope.id), modes:entry.scopes.map(scope => scope.mode),
          serial: entry.scopes.find(scope => scope.mode === 'serial')?.id,
          timeout: entry.scopes.findLast(scope => scope.timeout !== undefined)?.timeout ?? project.timeout,
          retries: rules(entry),
          parallel: project.fullyParallel || entry.scopes.some(scope => scope.mode === 'parallel'),
          sequential: entry.scopes.find(scope => scope.mode === 'serial' || scope.mode === 'default')?.id,
          allHooks: entry.scopes.some(scope => scope.beforeAll.length || scope.afterAll.length),
          locations: parts.map(item => originalLocation(file, sources.get(realpathSync(file)), item.location)), tags: allTags(entry),
          locks: declaredLocks(entry),
          only: entry.only || entry.scopes.some(scope => scope.only), selfOnly:entry.only,
          onlyScopes:entry.scopes.filter(scope => scope.only).map(scope => scope.id),
          expectedStatus: skip ? 'skipped' : fail ? 'failed' : 'passed',
          annotations: declaredAnnotations(entry, file),
        });
      });
    },
    configure(info, entry) {
      current = {info, title:entry.fullTitle, retries:rules(entry), stdio:{stdout:[], stderr:[]}, bytes:{stdout:0, stderr:0},
        location:entry.location && originalLocation(file, sources.get(realpathSync(file)), entry.location)};
      if (!selected?.[file]?.includes(entry.fullTitle)) throw Error('File or test outside inline selection');
      // The scheduler uses discovery identities to form compatible groups.
      // A worker has its own module cache. Compare the actual registries it
      // uses with one another, starting from the first test it loaded.
      const pool = workerPoolKey(getEffectivePool(entry, project.use));
      activePool ??= pool;
      if (pool !== activePool) {
        current.beforeTestError = true;
        throw Error('Playwright detected inconsistent test.use() options. Move worker options to the test file.');
      }
      if (!checkedConfig && project.configFile && project.configCheck) {
        checkedConfig = true;
        const statusFile = project.configCheck;
        const check = spawnSync(process.execPath, [import.meta.filename, project.configFile, project.tsconfig ?? '', 'check-config', project.name], {
          cwd:project.cwd ?? dir, encoding:'utf8', timeout:5000,
          env:{...process.env, PATH:dirname(process.execPath), HOME:dir, TMPDIR:dir, NODE_NO_WARNINGS:'1'},
        });
        if (check.status === 42) {
          current.beforeTestError = true;
          throw Error('Project "' + project.name + '" not found in the worker process. Make sure project name does not change.');
        }
        void statusFile;
      }
      if (entry.scopes.some(scope => scope.mode === 'serial')) {
        const missing = (selected[file] ?? []).find(title => !registry.has(title));
        if (missing) {
          current.beforeTestError = true;
          throw Error('Test not found in the worker process. Make sure test title does not change.');
        }
      }
      const plan = project.planned?.[file]?.[entry.fullTitle];
      if (plan) {
        info.expectedStatus = plan.expectedStatus;
        info.annotations = plan.annotations;
      }
      info.config = {rootDir:project.rootDir ?? project.testDir, workers: project.workers, updateSnapshots:project.updateSnapshots,
        argv:project.argv, projects:project.reportProjects ?? [info.project]};
      const {configDir, snapshotDir, snapshotPathTemplate, ignoreSnapshots} = project;
      info.project = { ...info.project, name, timeout, testDir, outputDir, expect: project.expect, use: project.use,
        workers: project.declaredWorkers,
        configDir, snapshotDir, snapshotPathTemplate, ignoreSnapshots };
      info.snapshotDir = resolve(snapshotDir, relative(testDir, file) + '-snapshots');
      info.line = current.location?.line;
      info.column = current.location?.column;
      info.repeatEachIndex = repeatEachIndex;
      info.testId = testId(project, file, info.titlePath, repeatEachIndex);
      Object.defineProperty(info, '_localFile', {value:path => local(dir, resolve(project.cwd ?? dir, path))});
      Object.defineProperty(info, '_rebaselines', {value:project.rebaselines});
      Object.defineProperty(info, '_steps', {value:[]});
      // The nearest frames in the generated project. A boxed step reports the
      // caller of the function that declared it.
      const userLocation = (stack, depth = 0) => {
        const roots = [dir, realpathSync(dir)].map(root => root + sep);
        const own = site => roots.some(root => site.file.startsWith(root)) && !site.file.includes(sep + 'node_modules' + sep);
        const path = name => name.startsWith('file:') ? fileURLToPath(name) : name;
        if (!stack) return getCallSites(50, {sourceMap:true}).map(frame =>
          ({file:path(frame.scriptName), line:frame.lineNumber, column:frame.columnNumber})).find(own);
        const sites = stack.split('\n').flatMap(line => {
          const match = /^\s+at (?:async )?(?:.*? \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
          return match ? [{file:path(match[1]), line:Number(match[2]), column:Number(match[3])}] : [];
        }).filter(own);
        return sites[Math.min(depth, sites.length - 1)];
      };
      Object.defineProperty(info, '_userLocation', {value:userLocation});
      // Every project frame below a call, the innermost first.
      const userFrames = stack => {
        const roots = [dir, realpathSync(dir)].map(root => root + sep);
        return stack.split('\n').flatMap(line => {
          const match = /^\s+at (?:async )?(?:.*? \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
          if (!match) return [];
          const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
          return roots.some(root => file.startsWith(root)) && !file.includes(sep + 'node_modules' + sep) ?
            [{file, line:Number(match[2]), column:Number(match[3])}] : [];
        });
      };
      Object.defineProperty(info, '_userFrames', {value:userFrames});
      info._reportError = error => plainTimeout(errors.serialize(error));
      info._boxError = errors.box;
      const key = JSON.stringify([project.index, file, entry.fullTitle, info.retry]);
      if (project.globalTimeout || project.reportSteps || project.interactive) {
        appendFileSync(project.events, JSON.stringify({key, startTime:new Date(info._startedAt),
          workerIndex:info.workerIndex, parallelIndex:info.parallelIndex}) + '\n');
      } else {
        appendFileSync(project.events, JSON.stringify({key, started:true}) + '\n');
      }
      const {stdio} = current;
      // stepId is intentionally non-enumerable in the final reporter API.
      // Live snapshots arrive independently, so carry the ID in the journal.
      const liveStep = step => ({...step, callId:step.stepId, steps:step.steps?.map(liveStep)});
      let scheduled = false;
      const publish = () => {
        if (scheduled || !project.uiLive) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          if (current?.info !== info || current.status) return;
          appendFileSync(project.events, JSON.stringify({key, startTime:new Date(info._startedAt), steps:info._steps.map(liveStep)}) + '\n');
        });
      };
      if (project.uiLive) info._liveSnapshot = ({callId, payload}) => {
        let html;
        try { ({html} = JSON.parse(payload)); } catch { return; }
        if (Array.isArray(html)) appendFileSync(project.events, JSON.stringify({
          key, startTime:new Date(info._startedAt), snapshot:{callId, phase:'after', html},
        }) + '\n');
      };
      Object.defineProperty(info, '_stepBoundary', {value:(step, phase) => {
        step[phase] = {stdout:stdio.stdout.length, stderr:stdio.stderr.length};
        publish();
      }});
      // A trace names its actions after the steps of the test. A spec can enable
      // the trace on its own.
      const trace = getEffectivePool(entry, project.use).get('trace')?.value;
      if (project.reportSteps || ((trace?.mode ?? trace ?? 'off') !== 'off')) {
        info._identifyStep = (record, category) =>
          Object.defineProperty(record, 'stepId', {value:category + '@' + (++steps)});
        // A null location marks a step of the runner itself.
        info._reportStep = (category, title, parent = info._phase, location) => {
          const record = {category, title, startTime:new Date()};
          if (isBoxed && category === 'fixture' && location && isBoxed(entry.pool, title))
            record.boxed = true;
          const site = location === null || category === 'fixture' ? undefined : location ?? userLocation();
          info._identifyStep(record, category);
          if (site) {
            record.location = site;
            const frames = location === undefined ? userFrames(new Error().stack) : [];
            Object.defineProperty(record, 'stack', {configurable:true, value:frames.length ? [site, ...frames.slice(1)] : [site]});
          }
          const children = parent ? parent.steps ??= [] : info._steps;
          children.push(record);
          info._stepBoundary(record, 'begin');
          return {record, end(error) {
            if (record.duration !== undefined) return;
            record.duration = Math.max(0, Date.now() - record.startTime.getTime());
            if (error) record.error = errors.serialize(error);
            info._stepBoundary(record, 'end');
          }};
        };
        const attach = info.attach.bind(info);
        info._attachToStep = attach;
        info.attach = async (name, options) => {
          const ctx = getActiveTestContext();
          const step = info._reportStep('test.attach', 'Attach', ctx?.activeStep);
          step.record.title = 'Attach "' + name + '"';
          try {
            await runWithTestContext({...ctx, activeStep:step.record}, () => attach(name, options));
          } catch (error) { step.end(error); throw error; }
          finally { step.end(); }
        };
      }
      Object.defineProperty(info.attachments, 'push', {configurable:true, writable:true, value(...items) {
        const step = getActiveTestContext()?.activeStep;
        if (step) (step.attachmentIndices ??= []).push(...items.map((_, n) => this.length + n));
        return Array.prototype.push.apply(this, items);
      }});
      artifacts ??= mkdtempSync(join(tmpdir(), 'blood-artifacts-'));
      Object.defineProperty(info, '_captures', {value:captures(info, dir, artifacts)});
      Object.defineProperty(info, '_tracing', {value:{artifactsDir:() => info._captures.artifactsDir()}});
      Object.defineProperty(info, '_attachErrorContext', {value:added => {
        // Each later hook repeats the summary of the attempt with its own errors.
        const failures = current.failures = [...new Set([...current.failures ?? [], ...added])];
        const details = [], text = this.formatErrors(failures, details);
        if (!details.some(detail => detail.message)) return;
        info._captures.collect({ok:false});
        const path = info.outputPath('error-context.md');
        writeFileSync(path, errorContext(info, current.location ?? details[0]?.location, text));
        // The trace viewer needs an attachment row. Plain step reporters
        // receive the attachment with the result, outside the user's steps.
        const step = (project.uiJournal || info._captures.isTracing()) && info._identifyStep
          ? info._reportStep('test.attach', 'Attach "error-context"', null, null) : undefined;
        const attach = () => info.attachments.push({name:'error-context', contentType:'text/markdown', path});
        if (step) runWithTestContext({info, steps:[], activeStep:step.record}, attach);
        else attach();
        step?.end();
        current.errorContext = true;
      }});
      if (project.uiJournal) current.uiLog = uiCapture(project.uiJournal, key, info);
      info.title = entry.title;
      info.tags = allTags(entry);
      if (!entry.scopes.some(scope => scope.timeout !== undefined)) info.timeout = timeout;
    },
    pendingModifier(mod) {
      const {title, info} = current;
      const key = JSON.stringify([project.index, file, title, info.retry]);
      let pending;
      if (mod) {
        const line = mod.location?.line;
        const source = line && readFileSync(local(dir, file), 'utf8').split('\n')[line - 1];
        pending = '"' + mod.type + '" modifier timeout of ' + info.timeout + 'ms exceeded.' +
          (source ? '\n> ' + line + ' | ' + source : '');
      }
      appendFileSync(project.events, JSON.stringify({key, pending}) + '\n');
    },
    formatErrors(failures, details) {
      // List soft failures themselves, not the group which carried them.
      const ungroup = error => error instanceof AggregateError && error._grouped ? error.errors.flatMap(ungroup) : [error];
      const list = errors.flatten([...new Set(failures.flatMap(ungroup))]).map(plainTimeout);
      details?.push(...list);
      return list.map(e => diagnosticText(e)).join('\n').slice(0, 65536);
    },
    // Blood is authoritative for statuses. Preserve the metadata and final
    // worker teardown streams that its per-attempt reply cannot carry.
    record(tail, ok, errors, defer = false) {
      if (!current) return '';
      const { title, info: { retry, annotations, expectedStatus, workerIndex, parallelIndex } } = current;
      const key = JSON.stringify([project.index, file, title, retry]);
      const changes = tail && project.exportEnvironment ? fixtureChanges(initial) : undefined;
      const {duration, attachments} = current.info;
      let diagnostic = '';
      if (errors?.length) {
        current.details = [];
        diagnostic = this.formatErrors(errors, current.details);
      }
      if (!tail) {
        const recorder = current.info._captures;
        if (!ok && diagnostic && !current.errorContext) current.info._attachErrorContext(errors);
        const result = {ok, errors:ok ? [] : current.details ?? []};
        if (!defer) recorder.finish(result);
        else {
          recorder.collect(result);
          recorder.attachTrace(result);
          current.finishTrace = () => recorder.writeTrace(result);
        }
      } else {
        current.finishTrace?.();
        current.finishTrace = undefined;
      }
      if (!tail) {
        current.ok = ok;
        current.status = current.info.status;
        if (workerInterrupted) {
          current.ok = false;
          current.status = 'interrupted';
          current.details = (current.details ?? []).filter(d => !/Test timeout of \d+ms exceeded/.test(d?.message ?? ''));
          if (!current.details.length) current.details = [{message:'Test was interrupted.'}];
        }
      }
      const startTime = new Date(current.info._startedAt).toISOString();
      const steps = current.info._steps?.length ? current.info._steps : undefined;
      const encoded = attachments.map(({body, ...rest}) => body == null ? rest :
        {...rest, body:Buffer.from(body).toString('base64')});
      appendFileSync(project.events, JSON.stringify({ key, annotations, expectedStatus, workerIndex, parallelIndex,
        startTime, steps, tags:current.info.tags, details:current.details, finished:true, status:current.status, ok:current.ok,
        duration, attachments:encoded, stdio:current.stdio, tail, changes, beforeTestError:current.beforeTestError, project:project.id }) + '\n');
      if (!tail && current.output && (project.preserveOutput === 'never' || (project.preserveOutput === 'failures-only' && ok)))
        rmSync(local(dir, current.output), {recursive:true, force:true});
      return diagnostic;
    },
    outputPath(info) {
      const output = local(dir, attemptDirectory(info, project, file));
      current.output = output;
      mkdirSync(output, { recursive: true });
      return output;
    },
  };
}

import { once } from 'node:events';
import { reporterSession } from './reference-reporter-session.mjs';
import { runPreprocess } from './reference-inline-preprocess.mjs';

  function makeSuite(title, type, parent, project) {
    const suite = {title, type, parent, tests:[], suites:[], project:() => project,
      titlePath:() => [...(parent?.titlePath() ?? []), title],
      allTests:() => [...suite.tests, ...suite.suites.flatMap(s => s.allTests())]};
    parent?.suites.push(suite);
    return suite;
  }
async function replayReporter(reporter, {report, result, teardownOutput}, planned = new Map(), hooks = {}) {
  const supported = new Set(['onBegin','onError','onStdOut','onStdErr','onStepBegin','onStepEnd',
    'onTestBegin','onTestEnd','onEnd','onExit']);
  for (const name of Object.getOwnPropertyNames(reporter.constructor.prototype))
    if (/^on[A-Z]/.test(name) && !supported.has(name)) throw Error('Unsupported reporter hook: ' + name);

  const rootSuite = makeSuite('', 'root');
  for (const project of report.config.projects) {
    if (planned.size && ![...cases(report)].some(({test}) => test.projectId === project.id)) continue;
    const group = makeSuite(project.name, 'project', rootSuite, project);
    for (const {parents, spec, test} of cases(report)) {
      if (test.projectId !== project.id) continue;
      let parent = group;
      const joinPath = report.config.pathSeparator === '\\'
        ? (base, rel) => win32.normalize(win32.join(base, rel))
        : (base, rel) => resolve(base, rel);
      for (const title of [spec.file, ...parents]) {
        parent = parent.suites.find(s => s.title === title) ??
          makeSuite(title, parent === group ? 'file' : 'describe', parent, project);
        if (parent.type === 'file') parent.location = {file:joinPath(project.testDir, spec.file), line:0, column:0};
      }
      const location = {file:joinPath(project.testDir, spec.file), line:spec.line, column:spec.column};
      const id = test.id ?? testId(project, location.file, [...parents, spec.title], test.repeatEachIndex);
      parent.tests.push(Object.assign(planned.get(id) ?? {}, test, {id, parent, title:spec.title, location, tags:test.tags ?? spec.tags.map(t => '@' + t),
        timeout:test.timeout ?? project.timeout, retries:test.retries ?? project.retries, titlePath:() => [...parent.titlePath(), spec.title],
        outcome:() => test.status, ok:() => test.status !== 'unexpected'}));
    }
  }
  await reporter.onBegin?.(report.config, rootSuite);
  for (const error of report.errors) await reporter.onError?.(error, error.workerInfo);
  const timeline = [];
  for (const test of rootSuite.allTests()) {
    for (const saved of test.results) {
      for (const {retry, order} of saved.blockedRetries ?? [])
        timeline.push({test, saved:{retry, order, status:'skipped', workerIndex:-1, parallelIndex:-1, duration:0,
          stdout:[], stderr:[], errors:[], attachments:[], annotations:test.annotations}});
      timeline.push({test, saved});
    }
    test.results = [];
  }
  // The host journal records the actual order in which the scheduler
  // started callbacks, including retries interleaved with other files.
  timeline.sort((a,b) => (Date.parse(a.saved.startTime) - Date.parse(b.saved.startTime)) ||
    (a.saved.order ?? Infinity) - (b.saved.order ?? Infinity));
  for (const {test, saved} of timeline) {
      const current = {retry:saved.retry, workerIndex:saved.workerIndex, parallelIndex:saved.parallelIndex,
        startTime:new Date(saved.startTime), duration:-1, status:'skipped', stdout:[], stderr:[], errors:[], attachments:[], steps:[]};
      test.results.push(current);
      await reporter.onTestBegin?.(test, current);
      for (const [stream, method] of [['stdout','onStdOut'],['stderr','onStdErr']]) {
        for (const chunk of saved[stream]) {
          const value = chunk.text ?? Buffer.from(chunk.buffer,'base64');
          current[stream].push(value);
          await reporter[method]?.(value, test, current);
        }
      }
      const attachments = saved.attachments.map(a => ({...a, body:a.body && Buffer.from(a.body,'base64')}));
      async function visit(steps, parent) {
        for (const value of steps ?? []) {
          const step = {title:value.title, category:value.category ?? 'test.step', parent, steps:[],
            location:value.location, subtitle:value.subtitle, params:value.params,
            annotations:value.annotations ?? [], attachments:[], titlePath:() => [...(parent?.titlePath() ?? []), value.title]};
          (parent ?? current).steps.push(step);
          await reporter.onStepBegin?.(test, current, step);
          await visit(value.steps, step);
          Object.assign(step, {duration:value.duration, error:value.error});
          for (const index of value.attachmentIndices ?? []) {
            if (!attachments[index]) throw Error('Invalid attachment index');
            step.attachments.push(attachments[index]);
            if (!current.attachments.includes(attachments[index])) current.attachments.push(attachments[index]);
          }
          await reporter.onStepEnd?.(test, current, step);
        }
      }
      await visit(saved.steps);
      Object.assign(current, {duration:saved.duration, status:saved.status, error:saved.error, errors:saved.errors,
        annotations:saved.annotations, attachments});
      await reporter.onTestEnd?.(test, current);
  }
  if (teardownOutput) process.stdout.write(teardownOutput);
  const override = await reporter.onEnd?.({...result, startTime:new Date(result.startTime)});
  hooks.onBeforeExit?.();
  await reporter.onExit?.();
  if (override?.status !== undefined && !['passed','failed','timedout','interrupted'].includes(override.status))
    throw Error('Invalid reporter status');
  return override?.status;
}

// Config files and reporters run outside the test host. Give them the same
// module resolution as tests.
function hookFixtureModules(resolveProject, onModuleAPI) {
  registerHooks({
    load(url, context, next) {
      // Strip imports used only as types before Node links the config or hook.
      if (url.startsWith('file:') && url.endsWith('.ts') && !url.includes('/node_modules/')) {
        const source = readFileSync(new URL(url), 'utf8');
        if (/^\s*(?:import|export)\b/m.test(source)) {
          const ts = require(join(bench, 'typescript'));
          process.setSourceMapsEnabled(true);
          const {outputText} = ts.transpileModule(source.replace(/\bassert(?=\s*\{)/g, 'with'), {
            fileName:fileURLToPath(url),
            compilerOptions:{target:ts.ScriptTarget.ESNext, module:ts.ModuleKind.ESNext, inlineSourceMap:true, inlineSources:true},
          });
          return {source:outputText, format:'module', shortCircuit:true};
        }
      }
      return loadProjectModule(url, context, next);
    },
    resolve(specifier, context, next) {
      if (specifier === '@playwright/test' || specifier === 'playwright/test')
        return {url:new URL('../client/test.js', import.meta.url).href, shortCircuit:true};
      if (specifier === 'playwright/lib/runner')
        return {url:new URL('./reference-web-server.mjs', import.meta.url).href, shortCircuit:true};
      if (specifier === 'playwright/lib/common')
        return {url:new URL('./reference-only-changed.mjs', import.meta.url).href, shortCircuit:true};
      if (specifier === 'node:module' || specifier === 'module') onModuleAPI?.();
      return resolveProject(specifier, context, next);
    },
  });
}

function interactiveConfigSession(file, tsconfig, cwd, env, sigint) {
  const child = fork(import.meta.filename, [file, tsconfig ?? '', 'interactive-config'], {
    cwd, execArgv:[], silent:true, env:{...env, PATH:dirname(process.execPath), HOME:cwd, TMPDIR:cwd,
      NODE_NO_WARNINGS:'1', PLAYWRIGHT_TEST:'1'},
  });
  let output = '', failure, offset = 0;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8').on('data', chunk => {
      output += chunk;
      process.stdout.write(chunk);
    });
  }
  const closed = new Promise(resolve => {
    child.once('error', error => { failure = error; });
    child.once('close', code => {
      if (code !== 0 && !sigint?.forceExit) failure ??= Error(output || 'Global hook exited prematurely');
      resolve();
    });
  });
  async function exchange(data, limit = 20000) {
    const timeout = setTimeout(() => {
      failure = Error('Global hook deadline exceeded');
      child.kill('SIGKILL');
    }, limit);
    try {
      const response = once(child, 'message');
      if (data) child.send(data);
      const result = await Promise.race([response, closed]);
      if (!result) {
        if (sigint?.forceExit) return {changes:{}, errors:[]};
        throw failure ?? Error('Missing global hook result');
      }
      return result[0];
    } finally { clearTimeout(timeout); }
  }
  let sequence = 0;
  const pending = new Map();
  child.on('message', ({id, error}) => {
    if (id === undefined) return;
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(Error(error));
    else request.resolve();
  });
  closed.then(() => {
    for (const request of pending.values()) request.reject(failure ?? Error('Config process closed'));
    pending.clear();
  });
  return {
    child,
    operate(action, path) {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, {resolve, reject});
        child.send({id, action, path}, error => {
          if (error) { pending.delete(id); reject(error); }
        });
      });
    },
    async read() {
      const result = await exchange();
      offset = output.length;
      return {...result, stdout:output};
    },
    async begin(input, deadline) {
      const budget = Math.max(1, Math.min(20000, deadline - performance.now()));
      const setup = await exchange({...input, budget}, budget + 1000);
      const end = output.length;
      return {...setup, output:output.slice(offset), async finish() {
        if (child.exitCode !== null || child.signalCode !== null || sigint?.forceExit) {
          await closed;
          return {errors:[], output:output.slice(end)};
        }
        const teardown = await exchange('cleanup');
        await closed;
        if (failure && !sigint?.forceExit) throw failure;
        return {...teardown, output:output.slice(end)};
      }};
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

function interactiveReporterSession(dir, sigint) {
  let child, closed, stdout = '', stderr = '';
  async function exchange(data, limit = 20000) {
    const response = new Promise(resolve => {
      const onMessage = msg => {
        if (msg?.event === 'onExit') return;
        child.off('message', onMessage);
        resolve([msg]);
      };
      child.on('message', onMessage);
      closed.then(() => child.off('message', onMessage));
    });
    const timer = limit ? setTimeout(() => child.kill('SIGKILL'), limit) : undefined;
    try {
      child.send(data);
      const message = await Promise.race([response, closed]);
      if (!message) {
        if (sigint?.forceExit) return {};
        throw Error(stderr || 'Reporter process exited before responding');
      }
      if (message[0].failure) throw Error(message[0].failure);
      return message[0];
    } finally { clearTimeout(timer); }
  }
  return {
    async plan(reporters, config, catalog) {
      const specs = [];
      const order = new Set();
      function visit(entry) {
        if (order.has(entry)) return;
        for (const dep of entry.deps) visit(dep);
        if (entry.cleanup) visit(entry.cleanup);
        order.add(entry);
      }
      for (const entry of catalog) if (entry.visit && !entry.required) visit(entry);
      const projects = [...order].map(entry => {
        const {project, required, runs, prerequisites} = entry;
        const tests = (required ? prerequisites : runs).flatMap((run, repeat) => run.map(spec => {
          const index = specs.push(spec) - 1;
          const {file, parts, annotations, expectedStatus, modes, locations} = spec;
          return {index, file, parts, annotations, expectedStatus, modes, locations, repeat};
        }));
        return {id:project.id, parallel:project.fullyParallel, required, tests};
      });
      child = fork(import.meta.filename, ['plan', 'interactive-reporter'], {
        cwd:dir, silent:true, execArgv:[], env:{PATH:dirname(process.execPath), HOME:dir, TMPDIR:dir, NODE_NO_WARNINGS:'1'},
      });
      child.on('message', msg => {
        if (msg?.event === 'onExit' && sigint) sigint.inOnExit = true;
      });
      closed = new Promise(resolve => child.once('close', () => resolve()));
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', chunk => {
          if (stream === child.stdout) { stdout += chunk; process.stdout.write(chunk); }
          else { stderr += chunk; process.stderr.write(chunk); }
        });
      }
      const result = await exchange({reporters, config, projects});
      if (!result.tests) return false;
      const keep = new Set();
      for (const {index, annotations, expectedStatus} of result.tests) {
        const spec = specs[index];
        keep.add(spec);
        Object.assign(spec, {annotations, expectedStatus, planned:{annotations, expectedStatus}});
      }
      for (const entry of catalog) {
        if (entry.required) { entry.runs = []; continue; }
        entry.runs = entry.runs.map(run => run.filter(spec => keep.has(spec)));
      }
      return result.skipSharding;
    },
    get started() { return !!child; },
    async replay(report, result, teardownOutput) {
      let override, failure;
      try { ({override} = await exchange({report, result, teardownOutput}, 0)); }
      catch (error) { failure = error.message; }
      return {stdout, stderr, failure, override, streamed:true};
    },
    async [Symbol.asyncDispose]() {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await closed;
      }
    },
  };
}

function followStreams(file, write) {
  const descriptor = openSync(file, 'r');
  const bytes = Buffer.alloc(65536);
  let pending = Buffer.alloc(0);
  function drain() {
    for (;;) {
      const n = readSync(descriptor, bytes);
      if (!n) return;
      pending = Buffer.concat([pending, bytes.subarray(0, n)]);
      let newline;
      while ((newline = pending.indexOf(10)) !== -1) {
        const event = JSON.parse(pending.subarray(0, newline));
        pending = pending.subarray(newline + 1);
        if (event.stream) write(event.text);
      }
    }
  }
  const timer = setInterval(() => { try { drain(); } catch { clearInterval(timer); } }, 10);
  return () => {
    clearInterval(timer);
    try { drain(); } finally { closeSync(descriptor); }
  };
}

async function serveSetupInteractive(plugins, before) {
  const abortController = new AbortController();
  let firstSigint = 0, sigintCount = 0;
  process.on('SIGINT', () => {
    const now = performance.now();
    if (sigintCount === 0) {
      sigintCount = 1;
      firstSigint = now;
      abortController.abort(Error('SIGINT'));
    } else if (now - firstSigint >= 1000) {
      process.exit(130);
    }
  });
  const [{setup, teardown, config, selected, budget, dir, driver, chromium}] = await once(process, 'message');
  process.env.BLOOD_DRIVER = driver;
  if (chromium) process.env.CHROMIUM = chromium;
  config.filteredProjects = config.projects.filter((_, i) => selected[i]);
  const sources = new Map();
  const hooks = diagnostics(sources, realpathSync(dir));
  const cleanups = [];
  const errors = [];
  const track = path => sources.set(realpathSync(path), readFileSync(path, 'utf8'));
  track(config.configFile);
  async function invoke(path) {
    track(path);
    const fn = (await import(pathToFileURL(path))).default;
    if (typeof fn !== 'function') throw Error(path + ': file must export a single function.');
    return fn(config);
  }
  async function start() {
    for (const factory of plugins) {
      abortController.signal.throwIfAborted();
      const plugin = typeof factory === 'function' ? factory() : factory;
      cleanups.push(() => plugin.teardown?.());
      await plugin.setup?.(config, dirname(config.configFile));
    }
    for (const path of teardown.reverse()) cleanups.push(() => invoke(path));
    for (const path of setup) {
      abortController.signal.throwIfAborted();
      const cleanup = await invoke(path);
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    }
  }
  let timer;
  const aborted = new Promise((_, reject) => {
    abortController.signal.addEventListener('abort', () => reject(abortController.signal.reason), {once:true});
  });
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abortController.abort(Error(config.globalTimeout && config.globalTimeout <= 20000 ?
          'Timed out waiting ' + config.globalTimeout / 1000 + 's for the global setup to run' : 'Global hook deadline exceeded'));
        reject(abortController.signal.reason);
      }, budget);
    });
    await Promise.race([start(), timeout, aborted]);
  } catch (error) {
    if (error?.message !== 'SIGINT') errors.push(hooks.serialize(error));
  } finally { clearTimeout(timer); }
  const changes = Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(process.env)])]
    .filter(key => process.env[key] !== before[key]).map(key => [key, process.env[key] ?? null]));
  const stop = once(process, 'message');
  await sendResult({changes, errors});
  await stop;
  const failures = [];
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { failures.push(hooks.serialize(error)); }
  }
  await sendResult({errors:failures}, true);
}

async function serveReporters() {
  const interactiveMode = process.argv[3] === 'interactive-reporter';
  if (interactiveMode) process.on('SIGINT', () => {});
  const [{config, projects, reporters}] = await once(process, 'message');
  hookFixtureModules(projectResolver());
  const instances = [];
  for (const {file, options} of reporters) {
    globalThis.require = createRequire(file);
    const Reporter = (await import(pathToFileURL(file))).default;
    instances.push({instance:new Reporter(options), file});
  }
  const planned = new Map();
  let plan = {};
  if (instances.some(r => r.instance.preprocess)) {
    const root = makeSuite('', 'root');
    const readOnly = new Set();
    for (const {id, tests, required, parallel} of projects) {
      const project = config.projects.find(p => p.id === id);
      const group = makeSuite(project.name, 'project', root, project);
      group.declaredMode = parallel ? 'parallel' : 'default';
      if (required) readOnly.add(group);
      for (const spec of tests) {
        let parent = group;
        for (const [i, title] of [spec.file, ...spec.parts.slice(0, -1)].entries()) {
          parent = parent.suites.find(s => s.title === title) ??
            makeSuite(title, i ? 'describe' : 'file', parent, project);
          parent.declaredMode = spec.modes[i];
        }
        const file = resolve(project.testDir, spec.file);
        const id = testId(project, file, spec.parts, spec.repeat);
        const test = {...spec, title:spec.parts.at(-1), id, parent, location:{file,...spec.locations.at(-1)}};
        planned.set(id, test);
        parent.tests.push(test);
      }
    }
    try { plan = await runPreprocess({reporters:instances, config, root, readOnly}); }
    catch (error) {
      plan.failure = String(error);
    }
    plan.tests = root.allTests().map(({index, expectedStatus, annotations}) => ({index, expectedStatus, annotations}));
  }
  const next = once(process, 'message');
  await sendResult(plan);
  const [data] = await next;
  let override;
  const hooks = interactiveMode ? {
    onBeforeExit: () => { try { process.send?.({event:'onExit'}); } catch {} },
  } : undefined;
  for (const {instance} of instances)
    override = await replayReporter(instance, data, planned, hooks) ?? override;
  await sendResult({override}, true);
}

// Defer interactive CLI entry until all module-level helpers are initialized.
async function runInteractiveMain() {
  const job = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  if (job.params?.watch) {
    const { watch: _w, ...baseParams } = job.params;
    const cwd = local(job.dir, job.options.cwd ?? '.');
    const initOpts = initialWatchOptions(baseParams, job.options.additionalArgs ?? []);
    const listFiles = async (filterOpts = {}) => {
      const listParams = { ...baseParams, list:true };
      if (filterOpts.projects?.length) listParams.project = filterOpts.projects;
      else delete listParams.project;
      if (filterOpts.grep) listParams.grep = filterOpts.grep;
      else delete listParams.grep;
      const listArgs = filterOpts.files?.length ? filterOpts.files : [];
      const res = await execute(job.runtime, job.dir, listParams, listArgs,
        job.weights, job.fixtureEnv, cwd, { ...job.reportEnv });
      const rootDir = res.report?.config?.rootDir || cwd;
      const projects = (res.report?.config?.projects ?? []).map(p => p.name).filter(Boolean);
      const files = new Set();
      for (const {spec} of cases(res.report)) if (spec.file) files.add(resolve(rootDir, spec.file));
      return { rootDir, projects, files: [...files] };
    };
    const meta = await listFiles();
    const watchRes = await runWatchLoop({
      cwd,
      rootDir: meta.rootDir,
      initialOptions: initOpts,
      projectNames: meta.projects,
      listTestFiles: async (filterOpts) => (await listFiles(filterOpts)).files,
      runTests: async ({ projects, files, grep, targetFiles, signal }) => {
        const runParams = { ...baseParams };
        if (projects?.length) runParams.project = projects;
        else delete runParams.project;
        if (grep) runParams.grep = grep;
        else delete runParams.grep;
        const args = targetFiles?.length
          ? targetFiles.map(f => RegExp.escape(relative(meta.rootDir, f)) + '$')
          : (files?.length ? files : []);
        const runSigint = { count:0, firstAt:0, inOnExit:false, interrupted:false, forceExit:false, signal, activeCleanup:null };
        signal?.addEventListener('abort', () => { runSigint.interrupted = true; }, { once:true });
        const r = await execute(job.runtime, job.dir, runParams, args,
          job.weights, job.fixtureEnv, cwd, { ...job.reportEnv, interactive:true, signal, sigint:runSigint });
        return { exitCode: r.exitCode, rawOutput: r.rawOutput || r.output, report: r.report, interrupted: runSigint.interrupted, streamed: r.streamed };
      },
      stdin: process.stdin,
      stdout: process.stdout,
    });
    await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
    process.exit(watchRes.exitCode);
  }
  const controller = new AbortController();
  const sigint = {
    count: 0,
    firstAt: 0,
    inOnExit: false,
    interrupted: false,
    forceExit: false,
    signal: controller.signal,
    activeCleanup: null,
  };
  const onSigint = () => {
    const now = performance.now();
    if (sigint.count === 0) {
      sigint.count = 1;
      sigint.firstAt = now;
      sigint.interrupted = true;
      controller.abort(Error('SIGINT'));
    } else if (now - sigint.firstAt >= 1000) {
      sigint.forceExit = true;
      try { sigint.activeCleanup?.(); } catch {}
      if (sigint.inOnExit) {
        process.off('SIGINT', onSigint);
        process.kill(process.pid, 'SIGINT');
        return;
      }
      if (sigint.pendingSummary && !sigint.summaryFlushed) {
        sigint.summaryFlushed = true;
        process.stdout.write(sigint.pendingSummary);
      }
      process.exit(130);
    }
  };
  process.on('SIGINT', onSigint);
  try {
    const result = await execute(job.runtime, job.dir, { ...job.params }, job.options.additionalArgs ?? [],
      job.weights, job.fixtureEnv, local(job.dir, job.options.cwd ?? '.'), { ...job.reportEnv, interactive:true, signal:controller.signal, sigint });
    if (result.rawOutput && !result.streamed) process.stdout.write(result.rawOutput);
    const code = sigint.interrupted ? 130 : result.exitCode;
    await Promise.all([process.stdout, process.stderr].map(stream => new Promise(done => stream.write('', done))));
    process.exit(code);
  } catch (error) {
    process.stderr.write(String(error?.stack ?? error) + '\n');
    process.exit(sigint.interrupted ? 130 : 1);
  }
}

if (import.meta.main && process.argv[2] === 'interactive') {
  queueMicrotask(runInteractiveMain);
} else if (import.meta.main && process.argv[2] === 'plan') {
  try { await serveReporters(); }
  catch (error) { await sendResult({failure:error.stack ?? String(error)}, true); }
} else if (import.meta.main && process.argv[4] === 'reporter') {
  hookFixtureModules(projectResolver());
  const Reporter = (await import(pathToFileURL(process.argv[2]).href)).default;
  const data = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const status = await replayReporter(new Reporter(data.options), data);
  writeFileSync(process.argv[3], JSON.stringify({status}));
} else if (import.meta.main && process.argv[4] === 'check-config') {
  const expectedName = process.argv[5] ?? '';
  globalThis.__filename = process.argv[2];
  globalThis.__dirname = dirname(process.argv[2]);
  process.env.BLOOD_INLINE_CONFIG = '1';
  const resolveProject = projectResolver(process.argv[3] || undefined);
  const configRequire = createRequire(process.argv[2]);
  globalThis.require = Object.assign(name => configRequire(name), configRequire, {
    resolve(name, options) {
      return (name.startsWith('.') && modulePath(resolve(globalThis.__dirname, name))) || configRequire.resolve(name, options);
    },
  });
  hookFixtureModules(resolveProject);
  const noop = () => {};
  globalThis.console = {log:noop, info:noop, warn:noop, error:noop, debug:noop};
  try {
    const config = (await import(pathToFileURL(process.argv[2]).href)).default;
    const names = (config?.projects ?? [{}]).map(p => p.name ?? '');
    process.exit(names.includes(expectedName) ? 0 : 42);
  } catch {
    process.exit(0);
  }
} else if (import.meta.main) {
  const interactiveConfig = process.argv[4] === 'interactive-config';
  if (interactiveConfig) process.on('SIGINT', () => {});
  globalThis.__filename = process.argv[2];
  globalThis.__dirname = dirname(process.argv[2]);
  process.env.BLOOD_INLINE_CONFIG = '1';
  const before = {...process.env};
  const resolveProject = projectResolver(process.argv[3] || undefined);
  const configRequire = createRequire(process.argv[2]);
  globalThis.require = Object.assign(name => configRequire(name), configRequire, {
    resolve(name, options) {
      return (name.startsWith('.') && modulePath(resolve(globalThis.__dirname, name))) || configRequire.resolve(name, options);
    },
  });
  let moduleAPI = false;
  hookFixtureModules(resolveProject, () => { moduleAPI = true; });
  const config = (await import(pathToFileURL(process.argv[2]).href)).default;
  const {'@playwright/test':internal = {}, _plugins = [], ...options} = config ?? {};
  checkKeys(internal, ['plugins']);
  const plugins = [...internal.plugins ?? [], ..._plugins];
  // JSON drops undefined values. A server variable set to undefined must unset it.
  for (const entry of [options, ...options.projects ?? []])
    for (const server of [entry.webServer ?? []].flat())
      for (const [key, value] of Object.entries(server.env ?? {}))
        if (value === undefined) server.env[key] = null;
  const hasHooks = Boolean(plugins.length || config?.globalSetup || config?.globalTeardown);
  const data = JSON.stringify(options, (_, value) => {
    if (value instanceof RegExp) return { source: value.source, flags: value.flags };
    if (typeof value === 'function') throw Error('Unsupported inline config function');
    return value;
  });
  delete process.env.BLOOD_INLINE_CONFIG;
  if (!hasHooks) process.on('message', async ({id, action, path}) => {
    try { await artifacts(action, path); process.send({id}); }
    catch (error) { process.send({id, error:error.message}); }
  });
  await sendResult({config:JSON.parse(data), hasHooks, moduleAPI, htmlTTY:!!process.stdin.isTTY, htmlTitle:process.env.PLAYWRIGHT_HTML_TITLE});
  if (hasHooks) await (interactiveConfig ? serveSetupInteractive(plugins, before) : serveSetup(plugins, before));
}

function checkKeys(object, allowed) {
  for (const key of Object.keys(object))
    if (!allowed.includes(key)) throw Error('Unsupported inline option: ' + key);
}

function regex(value) {
  if (typeof value === 'object') return new RegExp(value.source, value.flags);
  const match = /^\/(.*)\/([a-z]*)$/.exec(value);
  return match ? new RegExp(match[1], match[2]) : new RegExp(value, 'i');
}

function listFilter(dir, path) {
  if (path === undefined) return;
  return readFileSync(local(dir, path), 'utf8').split('\n').map(line => line.trim())
    .filter(line => line && !line.startsWith('#')).map(line => {
      const parts = line.split(/\s+[>›]\s+/);
      const project = /^\[(.*)\]$/.exec(parts[0])?.[1];
      if (project !== undefined) parts.shift();
      const file = parts.shift().replace(/:\d+(?::\d+)?$/, '');
      return { project, file:file.split(sep).join('/'), parts };
    });
}

function sourceMapFiles(path, cache) {
  if (cache.has(path)) return cache.get(path);
  let files = [];
  try {
    const content = readFileSync(path, 'utf8');
    const match = /\/\/[#@]\s*sourceMappingURL=(data:application\/json[^ \t\r\n]*)/i.exec(content);
    if (match) {
      const uri = match[1];
      const comma = uri.indexOf(',');
      if (comma !== -1) {
        const meta = uri.slice(0, comma);
        const body = uri.slice(comma + 1);
        const raw = meta.includes(';base64') ? Buffer.from(body, 'base64').toString('utf8') : decodeURIComponent(body);
        const map = JSON.parse(raw);
        if (Array.isArray(map.sources)) {
          files = map.sources.flatMap(src => [src, resolve(dirname(path), src)]);
        }
      }
    }
  } catch {}
  cache.set(path, files);
  return files;
}

function filters(dir, params, additionalArgs) {
  const mapCache = new Map();
  const files = [];
  for (let i = 0; i < additionalArgs.length; i++) {
    const arg = additionalArgs[i];
    if (arg === '--pass-with-no-tests') params['pass-with-no-tests'] = true;
    else if (arg === '--no-deps') params['no-deps'] = true;
    else if (arg.startsWith('--project=')) params.project = [params.project ?? [], arg.slice('--project='.length)].flat();
    else if (arg.startsWith('--grep=')) params.grep = arg.slice('--grep='.length);
    else if (arg === '-G' || arg === '-g') {
      if (i + 1 === additionalArgs.length) throw Error('Missing inline grep pattern');
      params[arg === '-G' ? 'grep-invert' : 'grep'] = additionalArgs[++i];
    } else {
      if (arg.startsWith('-')) throw Error('Unsupported inline argument: ' + arg);
      const [, pattern, line, column] = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(arg);
      files.push({ pattern: regex(pattern), line: Number(line), column: Number(column) });
    }
  }
  const include = listFilter(dir, params['test-list']);
  const exclude = listFilter(dir, params['test-list-invert']);
  return {
    byLine: files.some(f => f.line),
    file(file, path) {
      return (!files.length || files.some(f => matchesFile(f.pattern, path) || sourceMapFiles(path, mapCache).some(src => matchesFile(f.pattern, src)))) &&
        (!include || include.some(item => item.file === file.split(sep).join('/')));
    },
    spec(spec, project) {
      const matches = item => (item.project === undefined || item.project === project.name) &&
        item.file === spec.file && item.parts.every((part, i) => part === spec.parts[i]);
      if ((include && !include.some(matches)) || exclude?.some(matches)) return false;
      const mapped = spec.locations.at(-1)?.file;
      if (files.length && !files.some(f => (matchesFile(f.pattern, spec.path) || (mapped && matchesFile(f.pattern, mapped))) && (!f.line ||
        spec.locations.some(site => site.line === f.line && (!f.column || site.column === f.column))))) return false;
      const title = [project.name, spec.file, ...spec.parts, ...spec.tags].filter(Boolean).join(' ');
      const grep = (value, fallback) => value === undefined ? fallback : [value].flat().some(v => regex(v).test(title));
      return grep(project.grep, true) && grep(params.grep, true) &&
        !grep(project.grepInvert, false) && !grep(params['grep-invert'], false);
    },
  };
}

function runBlood(runtime, project, args, paths, timeout = 20000) {
  const manifest = join(runtime, 'project.json');
  writeFileSync(manifest, JSON.stringify(project));
  const child = command(join(root, 'runner/runner'), ['--workers', String(project.workers ?? 1), '--json', ...args, ...paths], runtime, manifest, {}, timeout);
  if (child.status > 1 || !child.stdout) throw Error(child.stderr || 'No Blood report');
  return { ...JSON.parse(child.stdout), exitCode: child.status, diagnostics: child.stderr };
}

// Replay the same completed report in a clean child for each local reporter.
function reportInline(runtime, dir, reporter, report, status, teardownOutput) {
  const path = modulePath(local(dir, reporter.path));
  if (!path) throw Error('Cannot load inline reporter: ' + reporter.path);
  const input = join(runtime, 'reporter.json');
  writeFileSync(input, JSON.stringify({report, result:status, options:reporter.options, teardownOutput}));
  const result = command(process.execPath, [import.meta.filename, path, input, 'reporter'], dir);
  if (result.status !== 0) return {...result, failure:result.stderr || 'Inline reporter failed'};
  result.override = JSON.parse(readFileSync(input, 'utf8')).status;
  return result;
}

// Playwright indents a code frame along with the rest of a test's error.
const indentFrames = report => JSON.parse(JSON.stringify(report), (key, value) =>
  key === 'snippet' && typeof value === 'string' ? value.replace(/^/gm, '   ') : value);

// An error thrown while a module loads names the first project frame.
function thrownError(error, dir) {
  const lines = error.split('\n');
  const first = lines.findIndex(line => /^\s+at /.test(line));
  if (first < 0) return;
  const roots = [...new Set([dir, realpathSync(dir)])];
  for (const frame of lines.slice(first)) {
    const match = /^\s+at (?:.*? \()?(.+?):(\d+):(\d+)\)?$/.exec(frame);
    if (!match) continue;
    const file = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
    const root = roots.find(root => file.startsWith(root + sep));
    if (!root || file.includes(sep + 'node_modules' + sep)) continue;
    const [line, column] = [Number(match[2]), Number(match[3])];
    const text = codeFrame(readFileSync(local(root, file), 'utf8'), {line, column});
    if (!text) return;
    const snippet = '   at ' + relative(root, file) + ':' + line + '\n\n' + text.replace(/ \| $/gm, ' |');
    // The frames stay below. Sub-errors and further errors are printed with them.
    return {message:[lines.slice(0, first).join('\n').trimEnd(), snippet, lines.slice(first).join('\n').trimEnd()].join('\n\n'),
      location:{file, line, column:column - 1}, snippet};
  }
}

function discoveryError({ error, path }, dir) {
  const thrown = dir && thrownError(error, dir);
  if (thrown) return thrown;
  const location = error.split(path + ':').slice(1).map(text => /^(\d+):(\d+)/.exec(text)).find(Boolean);
  if (!location) return { message: error };
  const [, line, column] = location.map(Number);
  const text = readFileSync(path, 'utf8');
  const source = text.split('\n')[line - 1];
  // Parser error locations use a zero-based column, unlike V8 stack frames.
  const site = {file:path, line, column};
  const snippet = '  at ' + relative(dirname(path), path) + ':' + line + '\n\n' + codeFrame(text, site);
  return {message:error + '\n> ' + line + ' | ' + source, location:{...site, column:column - 1}, snippet};
}

function matchesFile(pattern, path) {
  pattern.lastIndex = 0;
  if (pattern.test(path)) return true;
  pattern.lastIndex = 0;
  return process.platform === 'win32' && pattern.test(path.split(sep).join('/'));
}

function discover(runtime, project, filter, params) {
  const { testDir } = project;
  const paths = projectFiles(project, (file, path) => filter.file(file, path));
  if (!paths.length) return { specs: [], errors: [] };
  // Match runner/project_discovery.blood's scaled budget (max(20s, 1s * files)) plus headroom.
  const discoveryTimeout = Math.max(20000, 1000 * paths.length) + 5000;
  const catalog = runBlood(runtime, {...project, files:paths}, ['--list', '--pass-with-no-tests'], paths, discoveryTimeout);
  const errors = catalog.specs.filter(item => item.error).map(item => discoveryError(item, project.dir));
  if (catalog.exitCode && !errors.length) throw Error(catalog.diagnostics);
  const specs = catalog.specs.filter(item => !item.error).map(item => ({
    ...JSON.parse(item.title), path: item.path, file: relative(testDir, item.path).split(sep).join('/'),
  })).filter(item => filter.spec(item, project));
  if (params.list || filter.byLine || !specs.some(item => item.only)) return { specs, errors };
  const keep = new Set();
  for (const items of Map.groupBy(specs, spec => spec.path).values()) {
    // At every suite level prefer focused descendants to their siblings.
    const narrowed = new Set();
    for (const item of items) {
      const at = item.selfOnly ? item.scopes.length : item.scopes.indexOf(item.onlyScopes.at(-1));
      for (let i = 0; i < at; ++i) narrowed.add(item.scopes[i]);
    }
    for (const item of items)
      if (item.selfOnly || (item.only && !narrowed.has(item.onlyScopes.at(-1)))) keep.add(item);
  }
  return { specs: specs.filter(item => keep.has(item)), excluded: specs.filter(item => !keep.has(item)), errors };
}

function addTest(suites, item, project, outcome, attempts) {
  let suite;
  const displayFile = relative(project.rootDir ?? project.testDir, item.locations.at(-1)?.file || item.path).split(sep).join('/');
  for (const [i, title] of [displayFile, ...item.parts.slice(0, -1)].entries()) {
    const location = i ? item.locations[i - 1] : {line:0, column:0};
    suite = suites.find(s => s.title === title && s.line === location.line && s.column === location.column);
    if (!suite) {
      suite = { title, file: displayFile, ...location, specs: [], suites: [] };
      suites.push(suite);
    }
    suites = suite.suites;
  }
  const title = item.parts.at(-1);
  let spec = suite.specs.find(s => s.title === title);
  if (!spec) {
    spec = { title, file:displayFile.split(sep).join('/'), ...item.locations.at(-1),
      tags:item.tags.map(tag => tag.replace(/^@/, '')),
      parallel:item.parallel, tests:[], ok:true };
    suite.specs.push(spec);
  }
  const results = attempts.map(attempt => {
    const { status, retry, duration, stdout, stderr } = attempt;
    const message = stderr?.split(/\n(?:> \d+ \||    at )/)[0] ||
      (attempt.error?.includes('worker process exited unexpectedly')
        ? 'Error: ' + attempt.error.slice(attempt.error.indexOf('worker process exited unexpectedly'))
        : attempt.error || (status === 'interrupted' ? 'Test was interrupted.' : undefined));
    const error = status !== 'passed' && status !== 'skipped' && message ? { message } : undefined;
    const errors = attempt.details?.length ? attempt.details : (error ? [error] : []);
    return {
      status: status === 'expectedFailure' ? 'failed' : status === 'unexpectedPass' ? 'passed' : status,
      retry, duration, order:attempt.order, workerIndex: attempt.workerIndex, parallelIndex: attempt.parallelIndex,
      startTime:attempt.startTime, steps:attempt.steps, errorLocation:errors[0]?.location,
      error:errors[0] ?? error, errors, annotations: attempt.annotations ?? item.annotations,
      attachments: attempt.attachments ?? [],
      stdout: attempt.stdio?.stdout ?? (stdout ? [{ text: stdout }] : []),
      stderr: attempt.stdio?.stderr ?? (stderr ? [{ text: stderr }] : []),
    };
  });
  const last = attempts.at(-1);
  const {timeout, retries} = reportProject({...project, timeout:item.timeout, retries:item.retries});
  spec.tests.push({ timeout, retries, repeatEachIndex:spec.tests.filter(t => t.projectId === project.id).length, projectId:project.id, projectName: project.name, status: outcome, expectedStatus: last?.expectedStatus ?? item.expectedStatus,
    annotations: last?.annotations ?? item.annotations, results });
  if (outcome === 'unexpected') spec.ok = false;
  return results;
}

// Show the files of one snapshot comparison together.
function groupAttachments(attachments) {
  const groups = new Map(), result = [];
  for (const attachment of attachments ?? []) {
    const match = attachment.path && /^(.*)-(expected|actual|diff|previous)(\.[^.]+)?$/.exec(attachment.name);
    if (!match) { result.push(attachment); continue; }
    const [, name, kind] = match;
    if (!groups.has(name)) result.push(groups.set(name, {...attachment, name}).get(name));
    groups.get(name)[kind] = attachment.path;
  }
  return result;
}

function formatAttachments(dir, attachments) {
  const lines = [];
  for (const [i, attachment] of groupAttachments(attachments).entries()) {
    const {name, contentType, path, body} = attachment;
    if (name.startsWith('_')) continue;
    const title = '    attachment #' + (i + 1) + ': ' + name + ' (' + contentType + ') ';
    lines.push(title.padEnd(100, '─'));
    if (attachment.actual) {
      for (const [label, kind] of [['Expected: ','expected'], ['Received: ','actual'], ['Previous: ','previous'], ['Diff:     ','diff']])
        if (attachment[kind]) lines.push('    ' + label + relative(dir, attachment[kind]));
    } else if (path) {
      const localFile = relative(dir, path);
      lines.push('    ' + localFile);
      if (name === 'trace') {
        const file = localFile.split(sep).join('/');
        const quoted = /^[a-zA-Z0-9_./-]+$/.test(file) ? file :
          '"' + file.replace(/["\\$`]/g, '\\$&') + '"';
        lines.push('    Usage:', '', '        npx playwright show-trace ' + quoted, '');
      }
    } else if (body !== undefined && contentType?.startsWith('text/')) {
      const text = Buffer.from(body, 'base64').toString('utf8');
      const preview = text.length > 300 ? text.slice(0, 300) + '...' : text;
      for (const line of preview.split('\n')) lines.push('    ' + line);
    }
    lines.push('    '.padEnd(100, '─'));
  }
  return lines.length ? lines.join('\n') + '\n' : '';
}

function formatTitle(item, project) {
  const prefix = project.name ? '[' + project.name + '] › ' : '';
  const { line, column } = item.locations.at(-1);
  const file = relative(project.rootDir ?? project.testDir, item.locations.at(-1)?.file ?? item.path);
  return prefix + file + ':' + line + ':' + column + ' › ' + item.title;
}

function workerCount(value) {
  const percent = /^(\d+)%$/.exec(value);
  return integer(percent ? Math.max(1, Math.floor(cpus().length * percent[1] / 100)) : value, 1, 64);
}

function readLastRun(dir, custom, folder, cwd) {
  const path = local(dir, custom ? resolve(cwd, custom) : join(folder, '.last-run.json'));
  if (!lstatSync(path, {throwIfNoEntry:false})?.isFile()) return;
  return JSON.parse(readFileSync(path, 'utf8')).failedTests ?? [];
}

function integer(value, min, max) {
  if (!Number.isInteger(Number(value)) || Number(value) < min || Number(value) > max)
    throw Error('Unsupported inline numeric option: ' + value);
  return Number(value);
}

function defaultOutput(dir, cwd) {
  for (let folder = cwd; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, 'package.json'), {throwIfNoEntry:false})?.isFile()) return join(folder, 'test-results');
    if (folder === dir || folder === dirname(folder)) return join(cwd, 'test-results');
  }
}

function cleanOutputs(dir, phases) {
  const entries = phases.flat();
  const folders = new Set(entries.map(entry => local(dir, entry.project.outputDir)));
  const sources = entries.flatMap(({project, runs}) => [project.testDir, project.cwd, ...runs.flat().map(item => item.path)]);
  // Validate all selected directories before removing anything.
  for (const safe of folders) {
    if (safe === dir || sources.some(path => path === safe || path.startsWith(safe + sep)))
      throw Error('Output directory must not contain project sources');
  }
  for (const safe of folders) {
    if (lstatSync(safe, {throwIfNoEntry:false})?.isDirectory()) rmSync(safe, {recursive:true, force:true});
  }
}

const interruptedText = error => error.snippet ? diagnosticText(error) : error.message;

// Only inspect the disposable repository created by an inline fixture.
// In particular, never discover a parent checkout or inherit Git overrides.
async function inlineGitInfo(dir, settings, metadata, base, warn) {
  if (!settings?.commit && !settings?.diff) return;
  if (!lstatSync(local(dir, '.git'), {throwIfNoEntry:false})?.isDirectory()) return;
  const env = {PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_TERMINAL_PROMPT:'0'};
  const git = (...args) => {
    const result = spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=false', ...args], {
      cwd:dir, timeout:3000, maxBuffer:1 << 20, encoding:'utf8',
      env,
    });
    if (result.status === 0) return result.stdout;
  };
  if (settings.commit) {
    const record = git('log', '-1', '--format=format:%H%x00%h%x00%s%x00%B%x00%an%x00%ae%x00%at%x00%cn%x00%ce%x00%ct');
    if (record) {
      const [hash,shortHash,subject,body,an,ae,at,cn,ce,ct] = record.split('\0');
      metadata.gitCommit = {hash, shortHash, subject, body, branch:git('rev-parse','--abbrev-ref','HEAD')?.trim() ?? '',
        author:{name:an,email:ae,time:1000 * Number(at)}, committer:{name:cn,email:ce,time:1000 * Number(ct)}};
    }
  }
  if (settings.diff) {
    let revision = typeof base === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_/-]*$/.test(base)
      ? git('rev-parse', '--verify', base + '^{commit}')?.trim() : undefined;
    if (!revision && typeof base === 'string' && /^[a-f0-9]{40}$/.test(base)) {
      // Only local, disposable fixture origins are eligible. The timeout
      // fixture substitutes a local Node process for the entire SSH transport.
      const origin = git('remote', 'get-url', 'origin')?.trim();
      if (!origin) return;
      const transport = {...env};
      if (origin.startsWith('ssh://')) {
        const command = git('config', '--local', '--get', 'core.sshCommand')?.trim();
        const match = command?.match(/^"([^"]+)" "([^"]+\.js)"$/);
        if (!match || match[1] !== process.execPath || process.platform === 'win32') return;
        let script;
        try { script = local(dir, match[2]); } catch { return; }
        if (!lstatSync(script, {throwIfNoEntry:false})?.isFile()) return;
        const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
        transport.GIT_ALLOW_PROTOCOL = 'ssh';
        transport.GIT_SSH_VARIANT = 'ssh';
        transport.GIT_SSH_COMMAND = quote(process.execPath) + ' ' + quote(script);
      } else {
        try {
          if (!lstatSync(local(dir, origin), {throwIfNoEntry:false})?.isDirectory()) return;
        } catch { return; }
        transport.GIT_ALLOW_PROTOCOL = 'file';
      }
      const args = ['fetch', 'origin', base, '--no-tags', '--no-recurse-submodules'];
      const child = spawn('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
        {cwd:dir, env:transport, stdio:'ignore', detached:process.platform !== 'win32'});
      const timer = setTimeout(() => {
        warn('timeout of 3000ms exceeded while running "git fetch origin ' + base + '"');
        try {
          if (process.platform === 'win32') child.kill();
          else process.kill(-child.pid, 'SIGKILL');
        } catch { /* The process already exited. */ }
      }, 3000);
      try { await once(child, 'close'); }
      catch { return; }
      finally { clearTimeout(timer); }
      revision = git('rev-parse', '--verify', base + '^{commit}')?.trim();
      if (!revision) return;
    }
    const diff = git('diff','--no-ext-diff','--no-textconv',revision || 'HEAD','--');
    if (diff) metadata.gitDiff = diff;
  }
}

async function execute(runtime, dir, params, additionalArgs, weights, fixtureEnv, cwd, reportEnv) {
  const start = performance.now(), startTime = new Date().toISOString();
  if ('--project' in params) {
    params.project = params['--project'];
    delete params['--project'];
  }
  checkKeys(params, ['global-timeout','add-reporter','forbid-only', 'tsconfig', 'workers', 'list', 'reporter', 'grep', 'grep-invert', 'repeat-each', 'timeout', 'retries', 'debug', 'output', 'quiet', 'config', 'ui',
    'pass-with-no-tests', 'fail-on-flaky-tests', 'test-list', 'test-list-invert', 'max-failures', 'shard', 'fully-parallel', 'shuffle', '-x', 'project', 'no-deps',
    'browser', 'headed', 'update-snapshots', 'update-source-method', 'ignore-snapshots', 'only-changed', 'trace', 'last-failed-file']);
  if (params['last-failed-file']) reportEnv.lastRun = params['last-failed-file'];
  // Playwright's own wording for values which it rejects.
  const invalid = [];
  for (const option of ['retries', 'timeout', 'repeat-each', 'max-failures', 'global-timeout'])
    if (params[option] !== undefined && !/^\d+$/.test(String(params[option])))
      invalid.push('--' + option + ' must be a non-negative number');
  if (params.workers !== undefined && /^-/.test(String(params.workers))) invalid.push('Workers must be a positive number');
  else if (params.workers !== undefined && !/^\d+%?$/.test(String(params.workers)))
    invalid.push('Workers ' + params.workers + ' must be a number or percentage.');
  const rejected = message => ({exitCode:1, report:{config:{projects:[]}, suites:[], errors:[{message}], stats:{}},
    results:[], passed:0, failed:0, skipped:0, flaky:0, interrupted:0, didNotRun:0, stdout:'', stderr:message + '\n',
    output:message + '\n', outputLines:[], rawOutput:message + '\n'});
  if (invalid.length) return rejected(invalid.join('\n'));
  // The upstream inline fixture passes --workers=2 unless explicitly overridden.
  let workers = workerCount(params.workers ?? 2);
  const seed = shuffleSeed(params.shuffle);
  const selected = params.config && local(dir, resolve(cwd, params.config));
  const folder = selected && lstatSync(selected, {throwIfNoEntry:false})?.isDirectory();
  const configDir = folder ? selected : selected ? dirname(selected) : cwd;
  const configPath = selected && !folder ? selected : reportEnv.folder && !selected ? undefined : modulePath(join(configDir, 'playwright.config'));
  let config = {}, configError, configOutput = '', hasHooks = false, moduleAPI = false, htmlTTY, htmlTitle;
  const tsconfig = params.tsconfig && local(dir, resolve(cwd, params.tsconfig));
  if (configPath && !lstatSync(local(dir, configPath), {throwIfNoEntry:false})?.isFile())
    configError = Error(configPath + ' does not exist');
  if (tsconfig && !lstatSync(tsconfig, {throwIfNoEntry:false}))
    return rejected('--tsconfig "' + params.tsconfig + '" does not exist');
  await using session = configPath && !configError ? (reportEnv.interactive ?
    interactiveConfigSession(local(dir, configPath), tsconfig, cwd, fixtureEnv, reportEnv.sigint) :
    configSession(local(dir, configPath), tsconfig, cwd, fixtureEnv)) : undefined;
  if (reportEnv.sigint && session?.child) {
    reportEnv.sigint.activeCleanup = () => { try { session.child.kill('SIGKILL'); } catch {} };
  }
  try {
    if (session) ({ config, stdout:configOutput, hasHooks, moduleAPI, htmlTTY, htmlTitle } = await session.read());
  } catch (error) { configError = error; }
  const argv = ['playwright', 'test', ...additionalArgs];
  if (additionalArgs.includes('--')) additionalArgs = additionalArgs.slice(0, additionalArgs.indexOf('--'));
  const remaining = [];
  let lastFailed = false;
  for (let i = 0; i < additionalArgs.length; ++i) {
    const arg = additionalArgs[i];
    if (arg === '--reporter') {
      if (i + 1 === additionalArgs.length) throw Error('Missing inline reporter name');
      params.reporter = additionalArgs[++i];
    } else if (arg.startsWith('--reporter=')) params.reporter = arg.slice('--reporter='.length);
    else if (arg === '--last-failed') lastFailed = true;
    else if (arg.startsWith('--last-failed-file=')) reportEnv.lastRun = arg.slice('--last-failed-file='.length);
    else remaining.push(arg);
  }
  if (config.tsconfig !== undefined) {
    if (typeof config.tsconfig !== 'string') return rejected('config.tsconfig must be a string');
    if (!lstatSync(local(dir, resolve(configDir, config.tsconfig)), {throwIfNoEntry:false}))
      return rejected('config.tsconfig does not exist: ' + config.tsconfig);
  }
  if (config.workers !== undefined && !(Number.isInteger(config.workers) && config.workers > 0) &&
      !/^\d+%$/.test(config.workers)) return rejected('config.workers must be a number or percentage');
  const targets = reportTargets(params, config, cwd, configDir, reportEnv);
  if (reportEnv.folder && !params.config) for (const target of targets.html) target.path = join(dir, 'playwright-report');
  additionalArgs = remaining.filter(arg => {
    if (!arg.startsWith('--add-reporter=')) return true;
    const value = arg.slice('--add-reporter='.length);
    if (!value.startsWith('.')) throw Error('Unsupported additional reporter: ' + value);
    targets.custom.push({path:local(dir, resolve(cwd, value)), options:{}});
    return false;
  });
  const reporters = targets.terminal;
  // Configured reporters are resolved after starting the interactive child.
  if (reportEnv.interactive && reporters.includes('failures'))
    reportEnv.live = {write:text => process.stdout.write(text)};
  const omitTags = flag(reportEnv.FAILURES_OMIT_TAGS, targets.terminalOptions.failures?.omitTags);
  if (reportEnv.live && !reportEnv.interactive && !reporters.includes('failures')) throw Error('Interactive output requires the failures reporter');
  const filtered = (format, options) => onlyFailures(format, options, reportEnv.filter, params.list);
  const defaultReporter = !config.reporter && !params.reporter && !params.list;
  const allowed = ['name', 'timeout', 'repeatEach', 'retries', 'testDir', 'outputDir', 'grep', 'grepInvert', 'tag', 'expect', 'use', 'metadata',
    'testMatch', 'testIgnore', 'respectGitIgnore', 'dependencies', 'fullyParallel', 'workers', 'teardown', 'default',
    'snapshotDir', 'snapshotPathTemplate', 'ignoreSnapshots'];
  checkKeys(config, [...allowed, 'captureGitInfo', 'tsconfig', 'shard', 'maxFailures', 'retryStrategy', 'projects', 'reporter', 'preserveOutput', 'quiet', 'reportSlowTests',
    'globalTimeout', 'globalSetup', 'globalTeardown', 'updateSnapshots', 'updateSourceMethod', 'webServer',
    'workers', 'forbidOnly', 'failOnFlakyTests', 'build']);
  if (config.timeout !== undefined && (typeof config.timeout !== 'number' || !Number.isFinite(config.timeout) || config.timeout < 0))
    return rejected((configPath ? relative(dir, configPath) + ': ' : '') + 'config.timeout must be a non-negative number');
  if (params.workers === undefined && config.workers !== undefined) workers = workerCount(config.workers);
  const failOnFlaky = Boolean(params['fail-on-flaky-tests'] ?? config.failOnFlakyTests);
  const updateSnapshots = params['update-snapshots'] === true ? 'changed' : params['update-snapshots'] ?? config.updateSnapshots ?? 'default';
  if (!updateModes.includes(updateSnapshots)) throw Error('Invalid snapshot update mode: ' + updateSnapshots);
  const updateSourceMethod = params['update-source-method'] ?? config.updateSourceMethod ?? 'patch';
  if (!sourceMethods.includes(updateSourceMethod)) throw Error('Invalid source update method: ' + updateSourceMethod);
  const globalTimeout = params.debug || params.list ? 0 : integer(params['global-timeout'] ?? config.globalTimeout ?? 0, 0, 2147483647);
  const deadline = globalTimeout ? start + globalTimeout : Infinity;
  const filter = filters(dir, params, additionalArgs);
  const preserveOutput = config.preserveOutput ?? 'always';
  if (!['always','never','failures-only'].includes(preserveOutput)) throw Error('Invalid preserveOutput value');
  const rootPath = local(dir, resolve(configDir, config.testDir ?? '.'));
  const rootDir = rootPath.split(sep).join('/');
  const metadata = {...config.metadata};
  const github = fixtureEnv.GITHUB_ACTIONS && fixtureEnv.GITHUB_REPOSITORY;
  let base;
  if (github && /^[\w.-]+\/[\w.-]+$/.test(github) && /^https:\/\/[\w.-]+(:\d+)?$/.test(fixtureEnv.GITHUB_SERVER_URL ?? '')) {
    const repo = fixtureEnv.GITHUB_SERVER_URL + '/' + github;
    const sha = fixtureEnv.GITHUB_SHA;
    const ci = metadata.ci ??= {};
    if (sha) {
      ci.commitHash = sha;
      ci.commitHref = repo + '/commit/' + encodeURIComponent(sha);
    }
    if (fixtureEnv.GITHUB_EVENT_PATH) {
      try {
        const path = local(dir, fixtureEnv.GITHUB_EVENT_PATH);
        const stat = lstatSync(path);
        if (stat.isFile() && stat.size <= 1 << 20) {
          const pr = JSON.parse(readFileSync(path, 'utf8')).pull_request;
          if (pr && Number.isSafeInteger(pr.number) && typeof pr.title === 'string') {
            ci.prTitle = pr.title;
            ci.prHref = repo + '/pull/' + pr.number;
            base = pr.base?.sha;
          }
        }
      } catch { /* Optional CI metadata is unavailable outside the fixture. */ }
    }
  }
  await inlineGitInfo(dir, {commit:!!github, diff:!!github, ...config.captureGitInfo}, metadata, base,
    warning => { configOutput += warning + '\n'; });
  if (fixtureEnv.JENKINS_URL && /^https?:\/\//.test(fixtureEnv.BUILD_URL ?? ''))
    metadata.ci ??= {commitHref:fixtureEnv.BUILD_URL};
  const limit = integer(params['-x'] ? 1 : params['max-failures'] ?? config.maxFailures ?? 0, 0, 1000);
  let report = {config:{projects:[], rootDir, workers, metadata, argv, globalTimeout, maxFailures:limit,
    failOnFlakyTests:failOnFlaky, forbidOnly:Boolean(params['forbid-only'] ?? config.forbidOnly)}, suites:[], errors:[],
    stats:{startTime, expected:0, unexpected:0, skipped:0, flaky:0}};
  focusExclusions.set(report, []);
  if (configError) report.errors.push({message:configError.message});
  let results = [];
  const listing = [], retainedDirs = [];
  const files = new Set();
  let exitCode = 0, didNotRun = 0, failureIndex = 0, stdout = configOutput, stderr = '', rawOutput = configOutput;
  await using reporterHost = reportEnv.interactive ? interactiveReporterSession(dir, reportEnv.sigint) : reporterSession(dir);
  const catalog = [];
  const htmlDeclarations = new Map();
  const events = join(runtime, 'events.jsonl');
  writeFileSync(events, '');
  const rebaselines = join(runtime, 'rebaselines.jsonl');
  let interrupted = 0, firstWorker = 0, width = 0, total = 0, dots = '', blockedCount = 0;
  // As upstream, --browser stands for projects of its own.
  let projects = config.projects ?? [{}];
  if (params.browser !== undefined) {
    const name = String(params.browser).toLowerCase();
    if (!['all', 'chromium', 'firefox', 'webkit'].includes(name))
      return rejected('Unsupported browser "' + params.browser + '", must be one of "all", "chromium", "firefox" or "webkit"');
    if (config.projects)
      return rejected('Cannot use --browser option when configuration file defines projects. Specify browserName in the projects instead.');
    projects = (name === 'all' ? ['chromium', 'firefox', 'webkit'] : [name]).map(browserName => ({name:browserName, use:{browserName}}));
  }
  const forced = params.headed ? {headless:false} : {};
  for (const override of projects) {
    checkKeys(override, [...allowed, 'webServer']);
    const options = { ...config, ...override };
    const use = forceTrace({...reportEnv.ui && {screenshot:'on'}, ...config.use, ...override.use, ...forced}, params.trace);
    const traceMode = typeof use.trace === 'string' ? use.trace : use.trace?.mode ?? 'off';
    const project = {
      dir, cwd, argv, name: options.name ?? '', id: options.name ?? '', events, debug:Boolean(params.debug), preserveOutput,
      rootDir: rootPath, interactive: Boolean(reportEnv.interactive),
      uiLive:Boolean(reportEnv.ui && !params.list), uiJournal:reportEnv.uiJournal, uiList:Boolean(reportEnv.ui && params.list), globalTimeout, reportSteps:reportEnv.reportSteps || traceMode !== 'off' || targets.html.length > 0 || targets.custom.length + targets.perfetto.length + targets.blob.length > 0,
      quiet:params.quiet ?? config.quiet ?? false,
      workers: override.workers === undefined ? undefined : workerCount(override.workers),
      declaredWorkers: override.workers === undefined ? undefined : workerCount(override.workers),
      testDir: local(dir, resolve(configDir, options.testDir ?? '.')),
      outputDir: local(dir, params.output ? resolve(cwd, params.output) : resolve(configDir, options.outputDir || defaultOutput(dir, configDir))),
      metadata:options.metadata ?? {},
      tags: [options.tag ?? []].flat(),
      timeout: integer(params.timeout ?? options.timeout ?? 30000, 0, 2147483647),
      repeatEach: integer(params['repeat-each'] ?? options.repeatEach ?? 1, 0, 20),
      retries: normalizedRetries(params.retries === undefined ? options.retries ?? 0 : integer(params.retries, 0, 10)),
      grep: options.grep, grepInvert: options.grepInvert, updateSnapshots, rebaselines,
      ...snapshotSettings(options, configDir, params),
      snapshotDir: local(dir, resolve(configDir, options.snapshotDir ?? options.testDir ?? '.')),
      configFile: tsconfig ? undefined : configPath,
      loaderConfig: moduleAPI || reportEnv.asyncLoader ? configPath : undefined,
      asyncLoader: reportEnv.asyncLoader,
      loaderImport: reportEnv.loaderImport && local(dir, fileURLToPath(reportEnv.loaderImport)),
      configCheck: Boolean(!moduleAPI && !reportEnv.asyncLoader && !tsconfig && configPath && config.projects?.length),
      tsconfig: tsconfig ?? (config.tsconfig && local(dir, resolve(configDir, config.tsconfig))),
      buildExternal: Array.isArray(config.build?.external) ? config.build.external : undefined,
      use,
      testMatch: options.testMatch, testIgnore: options.testIgnore,
      fullyParallel: params['fully-parallel'] ?? options.fullyParallel ?? false,
      default: options.default, fixtureEnv,
      dependencies: params['no-deps'] ? [] : options.dependencies ?? [],
      teardown: params['no-deps'] ? undefined : options.teardown,
      respectGitIgnore: options.respectGitIgnore ?? options.testDir === undefined,
    };
    for (let i = 1; report.config.projects.some(p => p.id === project.id); ++i) project.id = project.name + i;
    // As upstream, one project server with only a port provides its base URL.
    const servers = config.projects ? override.webServer : undefined;
    if (servers && !Array.isArray(servers) && servers.port && !servers.url && project.use.baseURL === undefined)
      project.use = {...project.use, baseURL:'http://localhost:' + servers.port};
    if (reportEnv.testServer && [servers ?? []].flat().some(s => s.port !== undefined && s.url !== undefined))
      return rejected("Either 'port' or 'url' should be specified in projects[" + project.name + "].webServer.");
    const description = reportProject(project);
    if (reportEnv.testServer) description.use = {testIdAttribute:project.use.testIdAttribute};
    report.config.projects.push(description);
    catalog.push({project, servers, defaults:options.repeatEach ?? 1, runs:[], prerequisites:[]});
  }
  for (const {project} of catalog) project.reportProjects = report.config.projects;
  const names = catalog.map(({project}) => project.name);
  const unknown = [params.project ?? []].flat().filter(wanted => {
    const pattern = new RegExp('^' + wanted.split('*').map(RegExp.escape).join('.*') + '$', 'i');
    return !names.some(name => pattern.test(name));
  });
  try {
    if (unknown.length) throw Error((unknown.every(name => name.includes('*')) ? 'No projects matched' :
      'Project(s) ' + unknown.map(name => '"' + name + '"').join(', ') + ' not found') +
      '. Available projects: ' + names.map(name => '"' + name + '"').join(', '));
    projectGraph(catalog, params);
  }
  catch (error) { report.errors.push({message:error.message}); }
  let emptyShard = false, setup, teardownOutput = '', rebaselined = '';
  const streams = [];
  const hooks = names => [names ?? []].flat().map(name => {
    const file = modulePath(local(dir, resolve(configDir, name))) ?? createRequire(configPath).resolve(name);
    return local(dir, file);
  });
  // Top-level servers start before the global setup and stop after the global
  // teardown. Servers of the projects in the run live between the two.
  const serverOutput = {output:'', stdout:'', stderr:''};
  const running = !reportEnv.folder && !params.list && !reportEnv.externalSetup;
  const serve = async (servers, label) => {
    const prepare = server => ({...server, cwd:local(dir, resolve(configDir, server.cwd ?? '.'))});
    const host = await beginWebServers(cwd, fixtureEnv,
      Array.isArray(servers) ? servers.map(prepare) : prepare(servers), deadline,
      {label, signal:reportEnv.live?.signal ?? reportEnv.signal,
        onOutput:reportEnv.interactive ? (stream, chunk) => process.stdout.write(chunk) : undefined});
    report.errors.push(...host.errors);
    for (const [key,value] of Object.entries(host.changes))
      if (fixtureVariable(key)) fixtureEnv[key] = value;
    return host;
  };
  const stopServers = async host => {
    const stopped = await host.finish();
    report.errors.push(...stopped.errors);
    for (const key of Object.keys(serverOutput)) serverOutput[key] += stopped[key];
  };
  let webServers;
  try {
    if (running && !report.errors.length && config.webServer && !reportEnv.sigint?.interrupted) {
      webServers = await serve(config.webServer, 'config.webServer');
      const serverBase = webServers.changes.PLAYWRIGHT_TEST_BASE_URL;
      if (serverBase) for (const {project} of catalog) {
        project.serverBase = serverBase;
        project.use = {baseURL:serverBase, ...project.use};
      }
    }
    if (running && !report.errors.length && hasHooks && !reportEnv.sigint?.interrupted) {
      const projects = report.config.projects.map((project, i) =>
        ({...project, use:catalog[i].project.use, webServer:[catalog[i].servers ?? []].flat()}));
      setup = await session.begin({
        dir, selected:catalog.map(entry => entry.requested),
        config:{...report.config, webServer:Array.isArray(config.webServer) ? null : config.webServer, projects, configFile:configPath, globalTimeout, maxFailures:limit},
        setup:hooks(config.globalSetup), teardown:hooks(config.globalTeardown),
        driver:join(root, 'form-test'), chromium:process.env.CHROMIUM,
      }, deadline);
      report.errors.push(...setup.errors);
      stdout += setup.output;
      rawOutput += setup.output;
      configOutput += setup.output;
      for (const [key,value] of Object.entries(setup.changes))
        if (fixtureVariable(key)) fixtureEnv[key] = value;
    }
    const projectServers = [];
    try {
      // A worker evaluates the config after global setup has populated its environment.
      if (setup && !report.errors.length && catalog.some(({project}) =>
        project.use.connectOptions && !project.use.connectOptions.wsEndpoint)) {
        await using workerConfig = configSession(configPath, tsconfig, cwd, fixtureEnv);
        const {config: refreshed} = await workerConfig.read();
        for (const [index, {project}] of catalog.entries()) {
          const options = refreshed.projects?.[index]?.use?.connectOptions ?? refreshed.use?.connectOptions;
          if (options) project.use.connectOptions = options;
        }
      }
      if (running && !reportEnv.sigint?.interrupted) for (const {project, servers, visit} of catalog) {
        if (!visit || !servers || report.errors.length || reportEnv.sigint?.interrupted) continue;
        projectServers.push(await serve(servers, 'projects[' + project.name + '].webServer'));
      }
      if (reportEnv.folder) {
        if (configError) throw configError;
        const folder = local(dir, resolve(cwd, reportEnv.folder));
        const inputs = readdirSync(folder).filter(name => name.endsWith('.zip')).sort().map(name => local(dir, join(folder,name)));
        const printStatus = !targets.terminal.length && !targets.custom.length && !targets.github.length
          ? message => { configOutput += message + '\n'; stdout += message + '\n'; rawOutput += message + '\n'; }
          : undefined;
        const reportConfig = {
          ...(config.reportSlowTests !== undefined && {reportSlowTests:config.reportSlowTests}),
          ...(config.quiet !== undefined && {quiet:config.quiet}),
          ...(configPath && {configFile:configPath}),
          ...(config.reporter !== undefined && {reporter:typeof config.reporter === 'string' ? [[config.reporter]] : config.reporter}),
        };
        report = await mergeBlobs(inputs, folder, {
          ...(config.testDir && {rootDir:resolve(configDir, config.testDir)}),
          onStatus:printStatus,
          reportConfig,
        });
        results = [...cases(report)].flatMap(({test}) => test.results);
        total = [...cases(report)].length;
        width = report.config.workers;
      } else if (!reportEnv.sigint?.interrupted) {
        await runProjects();
        const target = catalog.find(entry => entry.requested);
        if (target && !reportEnv.sigint?.interrupted) {
          const applied = applyRebaselines(rebaselines, {method:updateSourceMethod, outputDir:target.project.outputDir, cwd, safe:path => local(dir, path)});
          rebaselined = applied.output;
          report.errors.push(...applied.errors.map(message => ({message})));
        }
      }
    } finally {
      for (const host of projectServers.reverse()) await stopServers(host);
      if (setup) {
        const teardown = await setup.finish();
        htmlTitle = teardown.htmlTitle ?? htmlTitle;
        for (const error of teardown.errors) {
          if (error.snippet && !targets.custom.length) error.message += '\n' + error.snippet;
          report.errors.push(error);
        }
        teardownOutput = teardown.output;
      }
    }

  } finally {
    if (webServers) await stopServers(webServers);
  }

  async function runProjects() {
    const unfiltered = filters(dir, {}, []);
    let changed;
    if (params['only-changed']) {
      try { changed = changedFiles(dir, configDir, params['only-changed']); }
      catch (error) { report.errors.push({message:'Error: ' + error.message}); return; }
    }
    for (const entry of catalog) {
      if (!entry.visit || report.errors.length && !params.list) continue;
      const {project} = entry;
      project.exportEnvironment = Boolean(project.teardown || catalog.some(item => item.deps.includes(entry)));
      const source = discover(runtime, project, entry.required ? unfiltered : filter, params);
      const {errors} = source;
      // The JSON and blob formats group by spec file and split child suites
      // from tests. Keep discovery order and helper locations for the viewer.
      if (targets.html.length) for (const item of source.specs) {
        const file = relative(rootDir, item.path).split(sep).join('/');
        const key = JSON.stringify([file, ...item.parts]);
        if (htmlDeclarations.has(key)) continue;
        let declaration = file;
        if (item.declarationFile) {
          try { declaration = relative(rootDir, local(dir, item.declarationFile)).split(sep).join('/'); }
          catch { /* Never disclose a module outside the fixture. */ }
        }
        htmlDeclarations.set(key, {file:declaration, order:htmlDeclarations.size});
      }
      const specs = source.specs.filter(item => filter.file(item.file, item.path) && filter.spec(item, project) &&
        (!changed || entry.required || affected(item.path, changed, dir)));
      if (source.excluded) focusExclusions.get(report).push(...source.excluded);
      if (report.config.forbidOnly && specs.some(s => s.only)) {
        const source = params['forbid-only'] ? "'--forbid-only' CLI flag" :
          "'forbidOnly' option in '" + relative(dir, configPath) + "'";
        for (const spec of specs.filter(s => s.only)) {
          const name = [relative(cwd, spec.path), ...spec.parts].join(' ');
          const site = spec.locations.at(-1);
          report.errors.push({message:"Error: item focused with '.only' is not allowed due to the " + source + ': ' +
            JSON.stringify(name) + '\n\n' + codeFrame(readFileSync(spec.path, 'utf8'), site) +
            '\n\n   at ' + relative(cwd, spec.path) + ':' + site.line, location:{file:spec.path, ...site}});
        }
      }
      report.errors.push(...errors);
      const repeat = (items, count) => Array.from({length:count}, () => items.map(spec => ({ ...spec })));
      entry.runs = repeat(specs, project.repeatEach);
      entry.prerequisites = repeat(source.specs, integer(entry.defaults, 1, 20));
    }
    if (!params.list && !filter.byLine && catalog.some(item => item.requested && item.runs.some(run => run.some(spec => spec.only)))) {
      for (const item of catalog) item.runs = item.runs.map(run => run.filter(spec => spec.only));
    }
    if (reportEnv.ui && params.list) {
      for (const line of readFileSync(events,'utf8').trim().split('\n').filter(Boolean)) {
        const {discovery} = JSON.parse(line);
        if (discovery) report.errors.push(discoveryError(discovery, dir));
      }
    }
    let phases = [];
    if (!report.errors.length || (reportEnv.ui && params.list)) {
      try {
        const reporters = targets.custom.map(({path, options}) => {
          const file = modulePath(local(dir, path));
          if (!file) throw Error('Cannot load inline reporter: ' + path);
          return {file, options};
        });
        const customShard = reporters.length && await reporterHost.plan(reporters, report.config, catalog);
        ({ phases, emptyShard } = selectProjects(catalog, customShard ? undefined : params.shard ?? config.shard, weights));
        if (customShard && !phases.length) emptyShard = true;
      }
      catch (error) { report.errors.push({message:error.message, reporterFailure:reporterHost.started}); }
    }
    retainedDirs.push(...phases.flat().map(({project}) => local(dir, project.outputDir)));
    if (reportEnv.testIds) {
      for (const {project, runs, requested} of phases.flat()) {
        if (requested) for (const [repeat, run] of runs.entries())
          runs[repeat] = run.filter(spec => reportEnv.testIds.has(testId(project, spec.path, spec.parts, repeat)));
      }
    }
    if (lastFailed) {
      // Applied after sharding, so each shard reruns its own failures.
      // Without an earlier run there is nothing to narrow the selection to.
      const previous = retainedDirs.map(folder => readLastRun(dir, reportEnv.lastRun, folder, cwd)).filter(Boolean);
      const failed = new Set(previous.flat());
      for (const {project, runs, requested} of previous.length ? phases.flat() : []) {
        if (!requested) continue;
        for (const [repeat, run] of runs.entries())
          runs[repeat] = run.filter(spec => failed.has(testId(project, spec.path, spec.parts, repeat)));
      }
    }
    const failedProjects = new Set();
    if (!params.list && !report.errors.length) cleanOutputs(dir, phases);

    const environments = new Map();
    for (const phase of phases) {
      const ready = [];
      for (const entry of phase) {
        const {project, runs} = entry;
        const count = runs.reduce((n, run) => n + run.length, 0);
        total += count;
        if (params.list) {
          for (const run of runs) for (const item of run) {
            files.add(item.path);
            listing.push('  ' + formatTitle(item, project));
            addTest(report.suites, item, project, 'skipped', []);
          }
        } else if (!entry.owners && (project.dependencies.some(name => failedProjects.has(name)) ||
            (limit && report.stats.unexpected >= limit))) {
          failedProjects.add(project.name);
          didNotRun += count;
          // Preserve discovered annotations even when a prerequisite failed.
          for (const run of runs) for (const item of run) addTest(report.suites, item, project, 'skipped', []);
        } else {
          const inherited = [...entry.deps, ...(entry.owners ?? [])].map(dep => environments.get(dep.project.id));
          project.fixtureEnv = Object.assign({}, fixtureEnv, ...inherited);
          environments.set(project.id, project.fixtureEnv);
          ready.push(entry);
        }
      }
      if (!ready.length) continue;
      const drain = reportEnv.onAttempt
        ? followAttempts(events, () => {}, omitTags, undefined, reportEnv.onAttempt, reportEnv.onStart)
        : reportEnv.live ? followAttempts(events, reportEnv.live.write, omitTags)
          : reportEnv.interactive && !params.quiet ? followStreams(events, text => process.stdout.write(text)) : undefined;
      let workerPreload;
      for (const line of readFileSync(events, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.discoveryPreload) workerPreload = local(dir, ev.discoveryPreload);
        } catch {}
      }
      const run = await executePhase(runtime, ready, {
        interactive:Boolean(reportEnv.interactive), workerPreload,
        signal:reportEnv.live?.signal ?? reportEnv.signal, operate:session && !hasHooks ? session.operate : artifacts,
        stopMs:integer(fixtureEnv.PWTEST_CHILD_PROCESS_TIMEOUT ?? 10000, 1, 20000),
        deadline, workers, firstWorker, seed, events, strategy:config.retryStrategy ?? 'immediate',
        limit:limit && !ready[0].owners ? limit - report.stats.unexpected : 0,
      }).finally(drain);
      for (const {id, changes} of run.environments ?? [])
        environments.set(id, {...environments.get(id), ...changes});
      firstWorker = run.next_worker;
      width = Math.max(width, run.workers);
      streams.push(...run.streams);
      for (const {stream, text} of run.streams) {
        if (stream === 'stdout') stdout += text;
        else stderr += text;
        rawOutput += text;
      }
      writeFileSync(events, '');
      for (const {item, project, outcome, attempts, blockedRetries} of run.entries) {
        if (outcome === 'didNotRun') {
          ++didNotRun;
          addTest(report.suites, item, project, 'skipped', []);
          continue;
        }
        if (outcome === 'interrupted') ++interrupted;
        else ++report.stats[outcome];
        if (outcome === 'unexpected' || (failOnFlaky && outcome === 'flaky')) {
          failedProjects.add(project.name);
          exitCode = 1;
        }
        for (const attempt of attempts) await mergeTraces(attempt, path => local(dir, path));
        const testResults = addTest(report.suites, item, project, outcome, attempts);
        if (blockedRetries?.length) testResults[0].blockedRetries = blockedRetries;
        results.push(...testResults);
        if (reporters.includes('line') || reporters.includes('list')) {
          const index = results.length - attempts.length + 1;
          rawOutput += '[' + index + '/' + total + '] ' + formatTitle(item, project) + '\n';
        }
        for (const [index, attempt] of attempts.entries()) {
          const {status} = attempt;
          if (status === 'passed' || status === 'expectedFailure') dots += '·';
          else if (status === 'skipped') dots += '°';
          else if (index < attempts.length - 1) dots += '×';
          else dots += status === 'timedOut' ? 'T' : 'F';
          if (attempt.blocked) {
            const depth = attempt.blocked - 1;
            const scope = item.scopes[depth];
            for (const other of run.entries) {
              if (other.item !== item && other.project === project &&
                  other.item.path === item.path && other.item.scopes[depth] === scope &&
                  !other.attempts.some(a => a.retry === attempt.retry)) {
                ++blockedCount;
                dots += '°';
              }
            }
          }
          if (!['passed', 'skipped', 'expectedFailure', 'interrupted'].includes(status)) {
            const detail = status === 'unexpectedPass' ? 'Expected to fail, but passed.' :
              attempt.error?.includes('worker process exited unexpectedly') ?
                'Error: worker process exited unexpectedly\n' + (attempt.stderr ?? '') : attempt.stderr || attempt.error;
            if (detail) {
              stderr += detail + '\n';
              rawOutput += detail + '\n';
            }
            rawOutput += formatAttachments(dir, attempt.attachments);
          }
        }
        if (outcome === 'unexpected') rawOutput += '\n' + (++failureIndex) + ') ' + formatTitle(item, project) + '\n';
      }
      for (const {worker, errors} of run.workerErrors ?? []) {
        const history = run.entries.filter(item => item.attempts.some(attempt => attempt.workerIndex === worker));
        const recent = history.slice(-10).map(({item, project}) => formatTitle(item, project));
        const context = '\n\nFailed worker ran ' + history.length + ' tests, last ' + recent.length +
          ' tests were:\n' + recent.join('\n');
        const last = history.at(-1);
        const slot = last?.attempts.find(a => a.workerIndex === worker)?.parallelIndex;
        for (const message of errors) report.errors.push({message:message + context,
          workerInfo:last && {workerIndex:worker, parallelIndex:slot, project:reportProject(last.project)}});
      }
      if (run.interrupted) {
        exitCode = 130;
        if (reportEnv.sigint && !targets.custom.length) {
          const lines = [];
          for (const {test} of cases(report)) {
            for (const result of test.results) {
              if (result.status !== 'interrupted') continue;
              for (const err of result.errors ?? [])
                if (err?.message && !lines.includes(interruptedText(err))) lines.push(interruptedText(err));
            }
          }
          if (interrupted && !lines.length) lines.push('Test was interrupted.');
          if (interrupted) lines.push(interrupted + ' interrupted');
          if (didNotRun) lines.push(didNotRun + ' did not run');
          reportEnv.sigint.pendingSummary = lines.length ? '\n' + lines.join('\n') + '\n' : '';
        }
        break;
      }
      if (run.expired) {
        report.errors.push({message:'Timed out waiting ' + globalTimeout / 1000 + 's for the test suite to run'});
        break;
      }
    }
  }
  if (!reportEnv.folder) report.stats.duration = performance.now() - start;
  if (!reportEnv.sigint?.interrupted && !setup?.errors.length && (targets.custom.length || targets.github.length || reportEnv.merge) && !params.list && !total && !emptyShard && !params['pass-with-no-tests'] && !params['only-changed'] &&
      !params['forbid-only'] && !params['test-list'] && !params['test-list-invert'])
    report.errors.push({message:'Error: No tests found'});
  const safe = path => local(dir, path);
  for (const path of targets.blob) await writeBlob(safe(path), report, safe, {params, cwd, env:reportEnv.blobEnv, tags:config.tag,
    shard:params.shard ?? config.shard, workers:width, reporter:config.reporter, clean:!fixtureEnv.PWTEST_BLOB_DO_NOT_REMOVE});
  const htmlPaths = reportEnv.merge && targets.html.length ? attachmentPaths(report) : undefined;
  if (reportEnv.merge) {
    const path = safe(join(dir, 'blob-report', 'report.zip'));
    await writeBlob(path, report, safe);
    report = await mergeBlobs([path], safe(dirname(path)));
    results = [...cases(report)].flatMap(({test}) => test.results);
  }
  if (targets.custom.length) rawOutput = configOutput;
  for (const reporter of reporterHost.started ? [null] : targets.custom) {
    const status = exitCode || report.errors.length ? 'failed' : 'passed';
    const result = {status, startTime, duration:report.stats.duration};
    const logs = reporter ? reportInline(runtime, dir, reporter, report, result, teardownOutput)
      : await reporterHost.replay(report, result, teardownOutput);
    if (logs.override) exitCode = logs.override === 'passed' ? 0 : 1;
    if (logs.failure) report.errors.push({message:logs.failure, reporterFailure:true});
    stdout += logs.stdout;
    stderr += logs.failure ? '' : logs.stderr;
    rawOutput += logs.stdout + (logs.failure ? '' : logs.stderr);
  }
  const shuffleNotice = seed === undefined ? '' : 'shuffle seed ' + seed;
  let header = '';
  if (!targets.custom.length && !params.list && total) {
    header = 'Running ' + total + (total === 1 ? ' test' : ' tests') + ' using ' + width +
      (width === 1 ? ' worker' : ' workers') + (shuffleNotice ? ' (' + shuffleNotice + ')' : '');
    rawOutput = header + '\n\n' + (reporters.includes('dot') ? dots + '\n' : '') + rawOutput;
  }
  if (params.list) {
    const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
    stdout += ['Listing tests:', ...listing, 'Total: ' + count(listing.length, 'test') + ' in ' + count(files.size, 'file')].join('\n') + '\n';
    rawOutput = stdout;
  }
  if (!reportEnv.sigint?.interrupted && report.errors.length) {
    // Replayed test and hook failures describe the original run. Only
    // merge or reporter errors fail the merge command itself.
    if (!reportEnv.folder || report.mergeError || report.errors.some(error => error.reporterFailure)) exitCode = 1;
    for (const error of report.errors) {
      const text = error.snippet ? diagnosticText(error) : error.message;
      stderr += text + '\n';
      if (!targets.custom.length || error.reporterFailure) rawOutput += text + '\n';
    }
    if (total)
      rawOutput += (report.errors.length === 1 ? '1 error was' : report.errors.length + ' errors were') +
        ' not a part of any test, see above for details\n';
  } else if (reportEnv.sigint?.interrupted) {
    exitCode = 130;
  } else if (!emptyShard && !report.suites.length && !params['pass-with-no-tests'] && !params['only-changed'] && !params['test-list'] && !params['test-list-invert']) {
    exitCode = 1;
    rawOutput += 'No tests found.\n';
    if (additionalArgs.length) rawOutput += 'Make sure that arguments are regular expressions matching test files.\n';
  }
  // Dot progress and annotations share the same per-test output boundary.
  const githubProgress = !params.list && targets.github.length && !targets.custom.length && reporters.every(name => name === 'dot');
  if (githubProgress) {
    rawOutput = configOutput + (header && reporters.length ? header + '\n\n' : '');
  } else if (!params.list && reporters.includes('failures')) {
    const output = failureOutput(report, {quiet:params.quiet ?? config.quiet, omitTags, slow:config.reportSlowTests, live:!!reportEnv.live});
    rawOutput = (targets.custom.length ? rawOutput : configOutput) + output;
  } else if (!params.list && blockedCount && !reportEnv.merge && !targets.custom.length &&
      reporters.length === 1 && reporters[0] === 'dot') {
    // A blocked callback has no result. Preserve the native progress above,
    // including the blocked siblings of each failed setup, then add totals.
    rawOutput += terminalOutput({...report, suites:[], errors:[]}, 'dot', {}, {...reportEnv, didNotRun, limit});
  } else if (!params.list && !targets.custom.length && (reportEnv.merge || reporters.length || targets.junit.length || (defaultReporter && !report.errors.length && total))) {
    const formats = reporters.length || targets.junit.length ? reporters : ['list'];
    const printable = indentFrames(report);
    // Terminal formats generate their own worker count. Keep the scheduler's seed visible.
    const notice = total && formats.length && shuffleNotice ? shuffleNotice + '\n' : '';
    rawOutput = configOutput + notice + formats.map(format => {
      // Module writes have no owning attempt. Use the complete event stream
      // when present, without duplicating test writes in the line output.
      const moduleOutput = !reportEnv.merge && format === 'line' && streams.some(chunk => !chunk.inAttempt);
      const input = moduleOutput ? structuredClone(printable) : printable;
      if (moduleOutput) for (const {test} of cases(input)) for (const result of test.results) {
        result.stdout = [];
        result.stderr = [];
      }
      const ordered = !reportEnv.merge && (defaultReporter || moduleOutput) ? streams : undefined;
      return terminalOutput(input, format, targets.terminalOptions[format] ?? {},
        {...reportEnv, globalTags:config.tag, width, ordered, quiet:params.quiet ?? config.quiet, dir, formatAttachments, didNotRun, limit, slow:config.reportSlowTests});
    }).join('');
  }
  if (!params.list && targets.github.length) {
    for (const [index, options] of targets.github.entries())
      rawOutput += githubOutput(report, {cwd, workspace:fixtureEnv.GITHUB_WORKSPACE, slow:config.reportSlowTests,
        omitTags:flag(reportEnv.GITHUB_OMIT_TAGS, options.omitTags), didNotRun,
        dot:githubProgress && !index && reporters.length, quiet:!githubProgress || index || (params.quiet ?? config.quiet)});
  }
  if (!targets.custom.length) {
    rawOutput += teardownOutput;
    stdout += teardownOutput;
  }
  stderr += rebaselined;
  rawOutput += rebaselined;
  for (const target of targets.junit) {
    const enabled = filtered('junit',target.options);
    // The original omits errors outside of tests.
    const content = junit({...(enabled ? failureReport(report) : report), errors:[]}, {...target,onlyFailures:enabled}, safe);
    if (!target.path) rawOutput += content;
    else {
      const file = safe(target.path);
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, content);
    }
  }
  if (!params.list) for (const target of targets.coverage) {
    const text = await coverageReport(report, target, {cwd, safe});
    stdout += text;
    rawOutput += text;
  }
  const customOnly = params.reporter === '' && targets.custom.length && !reporters.length && !targets.github.length;
  const parsedStats = customOnly ? parseTestRunnerOutput(rawOutput) : null;
  const passed = customOnly ? parsedStats.passed : report.stats.expected;
  const failed = customOnly ? parsedStats.failed : report.stats.unexpected;
  const skipped = customOnly ? parsedStats.skipped : report.stats.skipped;
  const flaky = customOnly ? parsedStats.flaky : report.stats.flaky;
  if (reportEnv.ui && !params.list) {
    const {readRegular} = await import('../client/snapshot-baseline.js');
    let budget = 12 << 20;
    for (const {test} of cases(report)) for (const result of test.results)
      for (const attachment of result.attachments ?? []) {
        if (!attachment.path || !budget) continue;
        const path = local(dir, attachment.path);
        const stat = lstatSync(path, {throwIfNoEntry:false});
        if (!stat?.isFile() || stat.size > budget) continue;
        const bytes = readRegular(path);
        if (!bytes) continue;
        attachment.body = bytes.toString('base64');
        budget -= bytes.length;
      }
  }
  if (!params.list && retainedDirs.length) {
    const folders = reportEnv.lastRun ? [join(runtime, 'last-run')] : retainedDirs.map(path => local(dir,path));
    // Tests which never ran are still to be run by --last-failed.
    const outcomes = JSON.parse(JSON.stringify(report));
    for (const {test} of cases(outcomes)) if (!test.results.length) test.status = 'unexpected';
    writeLastRun(outcomes, exitCode, folders);
    if (reportEnv.lastRun) {
      const target = local(dir, resolve(cwd, reportEnv.lastRun));
      mkdirSync(dirname(target), {recursive:true});
      writeFileSync(target, readFileSync(join(folders[0], '.last-run.json')));
    }
  }
  for (const target of targets.html) {
    const view = filtered('html', target.options) ? failureReport(report) : report;
    if (reportEnv.folder) {
      const folder = safe(target.path);
      const {writeMergedHtml} = await import('./reference-blob-html.mjs');
      await writeMergedHtml(view, folder, safe);
      continue;
    }
    const defaultFolder = join(dirname(defaultOutput(dir, configDir)), 'playwright-report');
    const folder = safe(reportEnv.html.OUTPUT_DIR ? resolve(cwd, reportEnv.html.OUTPUT_DIR) :
      target.options.outputFolder ? target.path : defaultFolder);
    const options = {...target.options, title:htmlTitle ?? reportEnv.html.TITLE ?? target.options.title,
      doNotInlineAssets:flag(reportEnv.html.DO_NOT_INLINE_ASSETS, target.options.doNotInlineAssets)};
    await writeHTML(view, folder, options, safe, htmlPaths, htmlDeclarations);
    for (const {outputDir} of report.config.projects) {
      if (folder === outputDir || folder.startsWith(outputDir + sep) || outputDir.startsWith(folder + sep))
        rawOutput += 'Configuration Error: HTML reporter output folder clashes with the tests output folder:\n' +
          '    html reporter folder: ' + folder + '\n    test results folder: ' + outputDir + '\n';
    }
    if (htmlTTY && !reportEnv.ci && !reportEnv.merge) {
      const from = fixtureEnv.INIT_CWD || cwd;
      const suffix = from === cwd && folder === defaultFolder ? '' : ' ' + (relative(from, folder) || '.');
      rawOutput += '\nTo open last HTML report run:\n  npx playwright show-report' + suffix + '\n';
    }
  }
  for (const outputFile of targets.perfetto) {
    try { writePerfetto(safe(perfettoPath(reportEnv, configDir, outputFile, cwd)), report); }
    catch (error) { exitCode = 1; stderr += error.message + '\n'; rawOutput += error.message + '\n'; }
  }
  // The JSON reporter formats each diagnostic while keeping result.error
  // available as the original structured error for consumers.
  for (const {test} of cases(report))
    for (const result of test.results)
      result.errors = result.errors.map(error => ({...error, message:diagnosticText(error)}));
  if (!reportEnv.folder && !reportEnv.ui && !targets.json.length)
    targets.json.push({path:join(dir, 'report.json')});
  for (const {path,options} of targets.json) {
    const output = local(dir, path);
    mkdirSync(dirname(output), {recursive:true});
    writeFileSync(output, JSON.stringify(filtered('json', options) ? failureReport(report) : report, null, 2));
  }
  if (!params.list && !targets.custom.length && (interrupted || reportEnv.sigint?.interrupted)) {
    const details = [];
    for (const {test} of cases(report)) {
      for (const result of test.results) {
        if (result.status !== 'interrupted') continue;
        for (const err of result.errors ?? [])
          if (err?.message && !details.includes(interruptedText(err))) details.push(interruptedText(err));
      }
    }
    if (interrupted && !details.length) details.push('Test was interrupted.');
    const summary = [...details];
    if (interrupted) summary.push(interrupted + ' interrupted');
    if (didNotRun) summary.push(didNotRun + ' did not run');
    if (summary.length) rawOutput += '\n' + summary.join('\n') + '\n';
  }
  if (!reportEnv.interactive) {
    stdout += serverOutput.stdout;
    stderr += serverOutput.stderr;
    rawOutput += serverOutput.output;
  }
  const streamed = Boolean(reportEnv.interactive);
  if (streamed && !targets.custom.length && (interrupted || reportEnv.sigint?.interrupted)) {
    if (!reportEnv.sigint?.summaryFlushed) {
      const lines = [];
      for (const {test} of cases(report)) {
        for (const result of test.results) {
          if (result.status !== 'interrupted') continue;
          for (const err of result.errors ?? [])
            if (err?.message && !lines.includes(interruptedText(err))) lines.push(interruptedText(err));
        }
      }
      if (interrupted && !lines.length) lines.push('Test was interrupted.');
      if (interrupted) lines.push(interrupted + ' interrupted');
      if (didNotRun) lines.push(didNotRun + ' did not run');
      if (reportEnv.sigint) reportEnv.sigint.summaryFlushed = true;
      if (lines.length) process.stdout.write('\n' + lines.join('\n') + '\n');
    }
  } else if (streamed && !targets.custom.length && rawOutput) {
    process.stdout.write(rawOutput);
  }
  const output = stripAnsi(rawOutput);
  const outputLines = output.split('\n').filter(line => line.startsWith('%%')).map(line => line.slice(2).trim());
  return { exitCode, report, results, passed, failed, skipped, flaky, interrupted, didNotRun,
    stdout, stderr, output, outputLines, rawOutput, teardownOutput, streamed };
}

function prepareInlineArgs(params, env, options) {
  const assigned = Object.fromEntries(Object.entries(fixtureChanges(hostEnvironment)).filter(([, value]) => value !== null));
  env = {...assigned, ...env};
  const {PWTEST_SHARD_WEIGHTS:weights, PW_TEST_REPORTER:reporter, PW_TEST_DEBUG_REPORTERS:debugReporters,
    PLAYWRIGHT_JSON_OUTPUT_NAME:name, PLAYWRIGHT_JSON_OUTPUT_FILE:file, PLAYWRIGHT_JSON_OUTPUT_DIR:outputDir,
    PLAYWRIGHT_LAST_RUN_OUTPUT_FILE:lastRun, TEST_WORKER_INDEX:workerIndex, ...fixtureEnv} = env;
  if (workerIndex !== undefined) throw Error('Unsupported inline option: TEST_WORKER_INDEX');
  if (fixtureEnv.PW_TEST_HTML_REPORT_OPEN === 'never') delete fixtureEnv.PW_TEST_HTML_REPORT_OPEN;
  const asyncLoader = fixtureEnv.PLAYWRIGHT_FORCE_ASYNC_LOADER === '1';
  if (asyncLoader) delete fixtureEnv.PLAYWRIGHT_FORCE_ASYNC_LOADER;
  // Never forward arbitrary Node flags to config or worker processes.
  const loaderImport = asyncLoader && /^--import\s+(file:\/\/\/\S+)$/.exec(fixtureEnv.NODE_OPTIONS)?.[1];
  if (loaderImport) delete fixtureEnv.NODE_OPTIONS;
  const cacheDir = takeCacheDir(fixtureEnv);
  const blobEnv = takeBlobEnv(fixtureEnv);
  if (debugReporters !== undefined && !['0','1'].includes(debugReporters)) throw Error('Invalid debug reporter option');
  if (process.env.FORCE_COLOR && fixtureEnv.NO_COLOR === undefined)
    fixtureEnv.FORCE_COLOR ??= process.env.FORCE_COLOR;
  const reportEnv = {asyncLoader, loaderImport, blobEnv, html:{}, filter:{}, name, file, lastRun, dir:outputDir, ci:!!fixtureEnv.CI, debug:debugReporters === '1', junit:{},
    color:fixtureEnv.FORCE_COLOR !== '0' && fixtureEnv.NO_COLOR === undefined};
  for (const key of Object.keys(fixtureEnv)) {
    if (fixtureEnv[key] === undefined && (fixtureVariable(key) || /^PLAYWRIGHT_(JSON|HTML|JUNIT)_ONLY_FAILURES$/.test(key))) {
      delete fixtureEnv[key];
      continue;
    }
    if (/^PLAYWRIGHT_HTML_(OPEN|TITLE|OUTPUT_DIR|DO_NOT_INLINE_ASSETS)$/.test(key)) reportEnv.html[key.slice('PLAYWRIGHT_HTML_'.length)] = fixtureEnv[key];
    else if (/^PLAYWRIGHT_PERFETTO_OUTPUT_(FILE|NAME|DIR)$/.test(key)) reportEnv[key] = fixtureEnv[key];
    else if (/^PLAYWRIGHT_(JSON|HTML|JUNIT)_ONLY_FAILURES$/.test(key)) reportEnv.filter[key] = fixtureEnv[key];
    else if (/^PLAYWRIGHT_JUNIT_(OUTPUT_(FILE|NAME|DIR)|FILE_ROOT|ADD_FILE_ATTRIBUTE|INCLUDE_RETRIES|INCLUDE_PROJECT_IN_TEST_NAME|STRIP_ANSI|SUITE_(NAME|ID))$/.test(key))
      reportEnv.junit[key.slice('PLAYWRIGHT_JUNIT_'.length)] = fixtureEnv[key];
    else if (/^PLAYWRIGHT_(FAILURES_OMIT_TAGS|GITHUB_OMIT_TAGS|FORCE_TTY|LIST_(OMIT_TAGS|PRINT_STEPS|PRINT_FAILURES_INLINE))$/.test(key))
      reportEnv[key.slice('PLAYWRIGHT_'.length)] = fixtureEnv[key];
    else if (!ignoredFixtureVariable(key)) continue;
    delete fixtureEnv[key];
  }
  if (fixtureEnv.DEBUG_COLORS === undefined) delete fixtureEnv.DEBUG_COLORS;
  if (reporter !== undefined && reporter !== '' && params.reporter === undefined) params = {...params, reporter};
  for (const [key, value] of Object.entries(fixtureEnv))
    if (!fixtureVariable(key) || typeof value !== 'string') throw Error('Unsupported inline option: ' + key);
  checkKeys(options, ['additionalArgs', 'cwd']);
  if (options.additionalArgs?.[0] === '--config')
    [params, options] = [{...params, ...mergeArguments(options.additionalArgs)}, {...options, additionalArgs:[]}];
  return {params, options, weights, fixtureEnv, reportEnv, cacheDir};
}

export function startInteractiveTest(info, files, params = {}, env = {}, options = {}) {
  const prepared = prepareInlineArgs(params, env, options);
  const dir = writeFiles(info, files, true);
  if (prepared.cacheDir) updateCache(info.outputPath(), prepared.cacheDir, dir, Object.keys(files));
  const runtime = mkdtempSync(join(tmpdir(), 'blood-inline-'));
  mkdirSync(join(runtime, 'client'));
  writeFileSync(join(runtime, 'client/spec-host.mjs'), 'import ' + JSON.stringify(new URL('../client/spec-host.mjs', import.meta.url).href));
  const jobPath = join(runtime, 'job.json');
  writeFileSync(jobPath, JSON.stringify({
    runtime, dir, params:prepared.params, options:prepared.options, weights:prepared.weights,
    fixtureEnv:prepared.fixtureEnv, reportEnv:prepared.reportEnv,
  }));
  const childEnv = {
    PATH: toolPath, HOME: dir, TMPDIR: dir, NODE_NO_WARNINGS: '1',
    ...browserEnvironment(),
    ...(process.env.FORCE_COLOR && {FORCE_COLOR: process.env.FORCE_COLOR}),
  };
  return interactiveProcess(import.meta.filename, ['interactive', jobPath], {
    cwd: dir, env: childEnv,
    cleanup: () => rmSync(runtime, { recursive: true, force: true }),
  });
}

export async function runInlineTest(info, files, params = {}, env = {}, options = {}, merge = false, mode = {}) {
  if (params['only-changed'] && (params.ui || params.watch)) {
    const modeName = params.ui ? 'UI' : 'watch';
    return {exitCode:1, ...parseTestRunnerOutput('Error: --only-changed is not supported in ' + modeName + ' mode\n')};
  }
  const prepared = prepareInlineArgs(params, env, options);
  params = prepared.params;
  options = prepared.options;
  const reportEnv = {...mode, ...prepared.reportEnv, merge};
  const dir = mode.folder || mode.reuse ? info.outputPath() : writeFiles(info, files, true);
  if (prepared.cacheDir) updateCache(info.outputPath(), prepared.cacheDir, dir, Object.keys(files));
  const runtime = mkdtempSync(join(tmpdir(), 'blood-inline-'));
  try {
    // Blood resolves the host, V8 cache and last-run state relative to cwd.
    // Keep them separate from both the generated project and the real repo.
    mkdirSync(join(runtime, 'client'));
    writeFileSync(join(runtime, 'client/spec-host.mjs'), 'import ' + JSON.stringify(new URL('../client/spec-host.mjs', import.meta.url).href));
    return await execute(runtime, dir, { ...params }, options.additionalArgs ?? [], prepared.weights, prepared.fixtureEnv, local(dir, options.cwd ?? '.'), reportEnv);
  } finally {
    rmSync(runtime, { recursive: true, force: true });
  }
}
