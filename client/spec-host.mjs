// The Blood parent owns discovery, browser matrix, retries, deadlines and reporting.
// This process only loads user JS/TS and invokes a selected callback with fixtures.
import { isUtf8 } from 'node:buffer';
import { StringDecoder } from 'node:string_decoder';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { AsyncLocalStorage } from 'node:async_hooks';
import { format, inspect } from 'node:util';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve as resolvePath, basename, dirname, sep, relative } from 'node:path';
import { attemptDirectory, fileHash } from './test-artifacts.js';
import { diagnostics, diagnosticText } from './diagnostics.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  registry,
  test as baseTest,
  declaredLocks,
  listTitles,
  finishDiscovery,
  resetRegistry,
  SkipSignal,
  runWithTestContext,
  getActiveTestContext,
  getEffectivePool,
  getScopePool,
  getDeclaredSkip,
  getSerialScopes,
  buildTestInfo,
  markSlow,
  buildUpstreamFixtures,
  installHooks,
  interruptedCalls,
  traceLiveRequests,
} from './test.js';
import { captures } from './project-artifacts.mjs';
import { readRecord, recordPath, testId, writeAttempt } from './project-results.mjs';
import { maxRetries, retryLimit } from './project-config.mjs';
import { trackImports } from './project-select.mjs';
import { allTags, entryRetries, errorContext, plainTimeout, reportSteps, trackAttachments, userFrames, writeCatalogs } from './attempt-report.mjs';
import { withSelectorScope, selectors } from './locators.js';
import { groupedErrors, withSoftAssertions } from './expect.js';
import { FixtureRunner, isWorkerTeardown } from './fixtures.js';
import { fixtureProblems } from './fixture-validation.js';
import { captureChildOutput } from './child-output.mjs';
import { CallbackClock, CallbackTimeout, INTERRUPTED, captureWorkerErrors, runCallback } from './test-clock.js';
import { chromium, firefox, webkit, blood, request as lazyRequest, fixtureBrowsers } from './browser-types.js';
import { errors as clientErrors } from './errors.js';
import { devices as clientDevices } from './third_party/device-descriptors.js';
import { runPreloads } from './preloads.mjs';
import { hooks } from './instrumentation.js';
import { fastResolve, hookRequire, loadProjectModule, projectResolver } from './project-resolver.mjs';

const engines = { chromium, firefox, webkit, blood, selectors, request: lazyRequest, errors: clientErrors, devices: clientDevices };

// Already active in this process. Do not let the relative path leak into user processes.
delete process.env.NODE_COMPILE_CACHE;
delete process.env.BLOOD_SUITE_PLAN;

const EXIT_SKIPPED = 77;
const EXIT_EXPECTED_FAILURE = 78;
const EXIT_UNEXPECTED_PASS = 79;
const EXIT_WORKER_ERROR = 80;
const EXIT_NO_RETRY = 81;
const EXIT_FINAL_UNEXPECTED_PASS = 82;

const [path, action, title, engine, retry] = process.argv.slice(2);
// A standby worker starts on one of the package's own modules, wherever the
// caller's working directory is.
let specFile = path ? resolvePath(path) : action === 'serve' ? fileURLToPath(new URL('./errors.js', import.meta.url)) : '';
const inline = process.env.BLOOD_INLINE_PROJECT
  ? (await import('../tools/reference-inline.mjs')).installInlineHost(specFile)
  : undefined;
const inlineDiscovery = process.env.BLOOD_INLINE_PROJECT && action === 'project-list'
  ? JSON.parse(readFileSync(process.env.BLOOD_INLINE_PROJECT, 'utf8'))
  : undefined;
const safeRealpath = file => { try { return realpathSync(file); } catch { return resolvePath(file); } };
const inlineTestFiles = new Map();
if (inlineDiscovery?.files) {
  for (const file of inlineDiscovery.files) {
    inlineTestFiles.set(safeRealpath(file), file);
  }
}
let loadingTestFile;
// Upstream CommonJS specs also use these when checking the user's stack frame.
if (process.env.BLOOD_UPSTREAM_REFERENCE && specFile) {
  globalThis.__filename = specFile;
  globalThis.__dirname = dirname(specFile);
  // Resolve the client's build relative to the compatibility distribution.
  // Leave the pinned source tree and the original test file untouched.
  if (specFile.endsWith('/.reference/playwright/tests/library/playwright-client.spec.ts'))
    globalThis.__dirname = fileURLToPath(new URL('../tools/installation/tests/library/', import.meta.url));
  globalThis.require = createRequire(specFile);
  if (!process.permission && specFile.includes('/.reference/playwright/tests/extension/')) {
    globalThis.require.resolve = id => {
      if (id === '../../packages/playwright-core/lib/tools/cli-client/cli.js')
        return fileURLToPath(new URL('./cli/main.js', import.meta.url));
      throw Error('Unknown extension fixture entry point: ' + id);
    };
  }
}

// The upstream event suite uses require.resolve to load this same emitter in
// a separate Node process. Keep its CommonJS resolver local to that host.
// A catalog worker loads multiple files. Select each file's adapters before
// resolving its imports, just as a single-file execution worker would.
let specURL, inlineSuite, eventSuite, locatorSuite, selectorRegistration, unitSuite, pageListeners;
function selectSpec(file) {
  specURL = pathToFileURL(file).href;
  inlineSuite = process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
    specURL.includes('/.reference/playwright/tests/playwright-test/');
  eventSuite = process.env.BLOOD_UPSTREAM_URL && specURL.includes('/.reference/playwright/tests/library/events/');
  // These standalone specs need neither the browser fixtures nor the HTTP servers.
  locatorSuite = process.env.BLOOD_UPSTREAM_URL && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
    specURL.endsWith('/.reference/playwright/tests/library/locator-parser.spec.ts');
  selectorRegistration = process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
    specURL.endsWith('/.reference/playwright/tests/library/selectors-register.spec.ts');
  unitSuite = process.env.BLOOD_UPSTREAM_URL && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
    new Map([
      ['mcp/config-resolve', {module:'reference-unit-mcp-config', imports:['./fixtures', '../../packages/playwright-core/lib/coreBundle']}],
      ['library/unit/code-frame', {module:'reference-unit-frame', imports:['../../../packages/isomorphic/codeFrame', '../../../packages/isomorphic/colors']}],
      ['library/unit/timeout-runner', {module:'reference-unit', imports:['../../../packages/isomorphic/timeoutRunner', '../../../packages/isomorphic/time']}],
      ['library/unit/serialized-fs', {module:'reference-unit', imports:['@utils/serializedFS']}],
      ['library/unit/codegen', {module:'reference-unit-codegen', imports:['../../../packages/trace-viewer/src/ui/codegen']}],
    ]).get(specURL.match(/\/\.reference\/playwright\/tests\/((?:library\/unit|mcp)\/[^/]+)\.spec\.ts$/)?.[1]);
  pageListeners = process.env.BLOOD_UPSTREAM_URL && specURL.endsWith('/.reference/playwright/tests/page/page-listeners.spec.ts');
}
selectSpec(specFile);
// The upstream channel lookup captures its config root at module load.
if (process.env.BLOOD_UPSTREAM_URL && !process.permission && specURL.includes('/.reference/playwright/tests/extension/')) {
  const root = mkdtempSync(resolvePath(realpathSync(tmpdir()), 'blood-reference-'));
  process.env.CHROME_CONFIG_HOME = root;
  // Channel lookup on macOS uses the home directory instead of XDG.
  if (process.platform === 'darwin') process.env.HOME = root;
  process.once('exit', () => rmSync(root, {recursive:true, force:true, maxRetries:3}));
}
if ((action === 'list' && process.permission && specURL.includes('/.reference/playwright/tests/')) || eventSuite || (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && specURL.includes('/.reference/playwright/tests/library/')))
  globalThis.require = createRequire(specFile);

// The pinned import probes spawn Node with the inherited environment.
// Keep the mapping inside their worker and its child processes.
if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && specURL.endsWith('/.reference/playwright/tests/library/browsers-path.spec.ts'))
  process.env.NODE_OPTIONS = '--import=' + new URL('../tools/reference-core-import.mjs', import.meta.url).href;

// Resolve the standard import only inside this child. Never change the user's
// project, node_modules tree, or the upstream reference process.
const project = process.env.BLOOD_TEST_PROJECT ? JSON.parse(readFileSync(process.env.BLOOD_TEST_PROJECT, 'utf8')) : undefined;
delete process.env.BLOOD_TEST_PROJECT;
if (project) process.chdir(project.cwd);
if (process.env.BLOOD_NODE_OPTIONS) {
  process.env.NODE_OPTIONS = process.env.BLOOD_NODE_OPTIONS;
  delete process.env.BLOOD_NODE_OPTIONS;
  if (project) await runPreloads(process.env.NODE_OPTIONS, project.cwd);
}
const projectUse = inline?.use ?? project?.use;
function plain(engine, opts = {}) {
  return opts && typeof opts === 'object' && !Array.isArray(opts) && Object.entries(opts).every(([k,v]) =>
    v === undefined || k === 'headless' && v === true ||
    k === 'executablePath' && engine === 'chromium' && typeof v === 'string' &&
    resolvePath(v) === v && v === chromium.executablePath());
}
const canStart = process.env.BLOOD_PRELAUNCH === '1' && !inline &&
  !process.env.BLOOD_UPSTREAM_REFERENCE && !process.env.PW_TEST_CONNECT_WS_ENDPOINT &&
  (engine === 'chromium' || engine === 'blood') && plain(engine, projectUse?.launchOptions) &&
  !projectUse?.channel && projectUse?.headless !== false;
if (canStart && !path && action === 'serve') await import('./index.js').catch(() => {});
if (inline || project) installHooks();
const initialEnv = project?.exportEnv && action !== 'list' ? {...process.env} : undefined;
const resolveProject = projectResolver(inline?.tsconfig ?? project?.tsconfig ?? process.env.BLOOD_TEST_TSCONFIG,
  inline?.configFile ?? project?.configSource);
delete process.env.BLOOD_TEST_TSCONFIG;
// Report the user's code, not the frames of this host. The upstream
// comparison keeps the complete inspected error for its triage.
const sources = new Map();
const hostFrames = [import.meta.dirname, pathToFileURL(import.meta.dirname).href];
const { serialize:serializeError, flatten, box } = diagnostics(sources, frame => /^\s*at /.test(frame) && !/\(?node:/.test(frame) && !hostFrames.some(path => frame.includes(path + '/')));
const serialize = error => plainTimeout(serializeError(error));
const user = userFrames(path => path.startsWith(sep) !== (process.platform === 'win32') && !path.startsWith(import.meta.dirname + sep) &&
  !path.includes(sep + 'node_modules' + sep));

// Captures of the current attempt, for the lifetime of this worker.
const artifactsDir = project && join(project.outputDir, '.playwright-artifacts-' + Number(process.env.TEST_WORKER_INDEX || 0));
if (project && action !== 'list') process.once('exit', () => {
  try { rmdirSync(artifactsDir); } catch { /* Never used. */ }
});

// Reporters follow a configured project through this journal.
let pendingStep;
function journal(event) {
  if (!project?.liveFile) return;
  const step = pendingStep?.();
  pendingStep = undefined;
  appendFileSync(project.liveFile, (step ? JSON.stringify(step) + '\n' : '') + (event ? JSON.stringify(event) + '\n' : ''));
}

function reportAttempt(info, trace) {
  const {testId, retry, workerIndex, parallelIndex} = info;
  const records = new WeakMap();
  let count = 0;
  const attachment = ({body, ...item}) => ({...item, body:body?.toString('base64')});
  Object.defineProperty(info, '_userLocation', {value:user.location});
  Object.defineProperty(info, '_userFrames', {value:user.frames});
  info._reportError = serialize;
  info._boxError = box;
  Object.defineProperty(info, '_stepBoundary', {value(step, phase, parent) {
    if (!project.reportSteps) return;
    if (phase === 'begin') {
      records.set(step, ++count);
      const id = count;
      if (pendingStep) journal();
      // The caller still completes the new step, for example with its target.
      const flush = pendingStep = () => {
        const {title, subtitle, params, category, location, startTime} = step;
        return {type:'step', testId, retry, id, parent:records.get(parent), title, subtitle, params, category, location, startTime};
      };
      queueMicrotask(() => { if (pendingStep === flush) journal(); });
    } else {
      const {title, location, duration, error, annotations} = step;
      journal({type:'stepEnd', testId, retry, id:records.get(step), title, location, duration, error, annotations});
    }
  }});
  // A trace names its actions after the steps of the test.
  if (project.reportSteps || (trace?.mode ?? trace ?? 'off') !== 'off') reportSteps(info, user, serialize);
  Object.defineProperty(info, '_tracing', {value:{artifactsDir() {
    mkdirSync(artifactsDir, {recursive:true});
    return artifactsDir;
  }}});
  const reported = new Set();
  Object.defineProperty(info, '_attachErrorContext', {value(errors) {
    // Each later hook repeats the summary of the attempt with its own errors.
    for (const error of errors) reported.add(error);
    const details = flatten(failures([...reported])).map(plainTimeout);
    if (!details.some(detail => detail.message)) return;
    info._captures.collect({ok:false});
    const path = info.outputPath('error-context.md');
    writeFileSync(path, errorContext(info, info.location ?? details[0]?.location, details.map(error => diagnosticText(error)).join('\n')));
    // The trace viewer needs a step. Reporters receive the attachment with the result.
    const step = info._captures.isTracing() ? info._reportStep('test.attach', 'Attach "error-context"', null, null) : undefined;
    const attach = () => info.attachments.push({name:'error-context', contentType:'text/markdown', path});
    if (step) runWithTestContext({info, steps:[], activeStep:step.record}, attach);
    else attach();
    step?.end();
  }});
  trackAttachments(info, (items, step) =>
    journal({type:'attach', testId, retry, step:records.get(step), attachments:items.map(attachment)}));
  journal({type:'begin', testId, retry, workerIndex, parallelIndex, startTime:new Date(info._startedAt)});
}

// Soft assertions and several independent failures arrive in one
// AggregateError. List the failures themselves.
function failures(errors) {
  return [...new Set(errors.flatMap(function unwrap(error) {
    return error instanceof AggregateError && error._grouped ? error.errors.flatMap(unwrap) : [error];
  }))];
}

const clientTest = new URL('./test.js', import.meta.url).href;
const clientIndex = new URL('./index.js', import.meta.url).href;
const commonDeps = new URL('../tools/reference-only-changed.mjs', import.meta.url).href;
hookRequire((name, context, next) => {
  if (name === '@playwright/test' || name === 'playwright/test') return {url:clientTest};
  if (name === 'playwright' || name === 'playwright-core') return {url:clientIndex};
  if (name === 'playwright/lib/common') return {url:commonDeps};
  // The upstream catalog has its own resolver, see below.
  if (action === 'list' && process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1') return next(name);
  return resolveProject(name, context, next);
});

registerHooks({
  resolve(specifier, context, next) {
    if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
        specifier === '../../packages/playwright-core/lib/coreBundle' &&
        context.parentURL?.endsWith('/.reference/playwright/tests/library/heap.spec.ts'))
      return {url:new URL('../tools/reference-heap.mjs', import.meta.url).href,shortCircuit:true};
    if (!process.permission && specifier === '../../packages/playwright-core/lib/coreBundle' &&
        context.parentURL?.endsWith('/.reference/playwright/tests/config/utils.ts'))
      return {url:new URL('../tools/reference-trace-parser.mjs', import.meta.url).href,shortCircuit:true};
    if (inlineSuite && !process.permission && context.parentURL === specURL) {
      if (specURL.endsWith('/test-server.spec.ts')) {
        if (specifier === '../../packages/playwright/lib/isomorphic')
          return {url:new URL('../bench/node_modules/playwright/lib/isomorphic.js', import.meta.url).href, shortCircuit:true};
        if (specifier === 'ws')
          return {url:new URL('../tools/reference-inline-ws.mjs', import.meta.url).href, shortCircuit:true};
      }
      if (specURL.endsWith('/reporter-html.spec.ts') && specifier === '../config/serviceWorkerCoverage')
        return {url:new URL(specifier + '.ts', specURL).href, shortCircuit:true};
    }
    if (inlineSuite && !process.permission && context.parentURL === specURL && specifier === '../config/remoteServer')
      return {url:new URL('../tools/reference-remote-server.mjs', import.meta.url).href, shortCircuit:true};
    if (inlineSuite && !process.permission && context.parentURL === specURL && specifier === './ui-mode-fixtures')
      return {url:new URL('../tools/reference-ui.mjs', import.meta.url).href, shortCircuit:true};
    if (inlineSuite && !process.permission && context.parentURL?.endsWith('/playwright-test/reporter-only-failures.spec.ts') &&
        specifier === '../../packages/utils/third_party/extractZip')
      return {url:new URL(specifier + '.ts', context.parentURL).href, shortCircuit:true};
    if (inlineSuite && context.parentURL?.endsWith('/packages/utils/third_party/extractZip.ts') &&
        ['debug','get-stream','yauzl'].includes(specifier)) {
      const fixture = createRequire(new URL('../tools/reference-deps/package.json', import.meta.url));
      return {url:pathToFileURL(fixture.resolve(specifier)).href, shortCircuit:true};
    }
    if (inlineSuite && !process.permission && context.parentURL === pathToFileURL(realpathSync(specFile)).href &&
        (specifier === 'colors/safe' || specifier === 'xml2js')) {
      const fixture = createRequire(new URL('../tools/reference-deps/package.json', import.meta.url));
      return {url:pathToFileURL(fixture.resolve(specifier)).href, shortCircuit:true};
    }
    if (inlineSuite && !process.permission && specifier === './playwright-test-fixtures' && context.parentURL === pathToFileURL(realpathSync(specFile)).href)
      return {url:new URL('../tools/reference-inline.mjs', import.meta.url).href,shortCircuit:true};
    if (process.env.BLOOD_UPSTREAM_URL && context.parentURL?.includes('/.reference/playwright/tests/')) {
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && (
          (specifier === 'commander' && context.parentURL.endsWith('/tests/mcp/config-resolve.spec.ts')) ||
          (specifier === '@zip.js/zip.js' && context.parentURL.endsWith('/tests/mcp/annotate.spec.ts'))))
        return next(specifier, {...context, parentURL:new URL('../tools/reference-deps/package.json', import.meta.url).href});
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && specifier === 'debug' &&
          context.parentURL.endsWith('/tests/installation/npmTest.ts')) {
        const fixture = createRequire(new URL('../tools/reference-deps/package.json', import.meta.url));
        return {url:pathToFileURL(fixture.resolve(specifier)).href, shortCircuit:true};
      }
      if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1' && context.parentURL === specURL) {
        if (specifier === '../../packages/playwright-core/lib/coreBundle' && specURL.endsWith('/tests/library/browsertype-launch-selenium.spec.ts'))
          return {url:new URL('../tools/reference-selenium.mjs', import.meta.url).href, shortCircuit:true};
        if (specifier === './npmTest' && specURL.endsWith('/tests/installation/connect-to-selenium.spec.ts'))
          return {url:new URL('../tools/installation/selenium.mjs', import.meta.url).href, shortCircuit:true};
      }
      if ((specifier === './npmTest' || specifier === '../../packages/playwright-test') && context.parentURL === specURL && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
          /\/tests\/installation\/[^/]+\.spec\.ts$/.test(specURL))
        return {url:new URL('../tools/reference-installation.mjs', import.meta.url).href, shortCircuit:true};
      if (locatorSuite && context.parentURL === specURL && [
        '../../packages/playwright-core/lib/coreBundle', '../../packages/isomorphic/locatorUtils',
        '../../packages/playwright-core/src/client/locator',
      ].includes(specifier))
        return {url:new URL('../tools/reference-locator.mjs', import.meta.url).href, shortCircuit:true};
      if (unitSuite && context.parentURL === specURL && unitSuite.imports.includes(specifier))
        return {url:new URL('../tools/' + unitSuite.module + '.mjs', import.meta.url).href, shortCircuit:true};
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
          /\/\.reference\/playwright\/tests\/image_tools\/(unit|fixtures)\.spec\.ts$/.test(specURL) &&
          (context.parentURL === specURL || context.parentURL === new URL('./utils.ts', specURL).href)) {
        const imageImports = new Map([
          ['../playwright-test/stable-test-runner', '../tools/reference-stable.mjs'],
          ['playwright-core/lib/utilsBundle', '../tools/reference-images.mjs'],
          ['../../packages/playwright-core/lib/coreBundle', '../tools/reference-images.mjs'],
          ['./utils', new URL('./utils.ts', specURL).href],
          ['ssim.js', '../tools/reference-images-ssim.mjs'],
        ]);
        if (imageImports.has(specifier))
          return {url:new URL(imageImports.get(specifier), import.meta.url).href, shortCircuit:true};
      }
      if (specifier === 'playwright-test-plugin' && context.parentURL === specURL &&
          specURL.endsWith('/tests/installation/fixture-scripts/plugin.spec.ts'))
        return {url:new URL('../playwright-test-plugin/index.ts', specURL).href, shortCircuit:true};
      if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
          context.parentURL.endsWith('/tests/electron/electronTest.ts')) {
        if (specifier === '../config/baseTest')
          return {url:new URL('../tools/reference-test.mjs', import.meta.url).href, shortCircuit:true};
        if (['playwright', '../config/traceViewerFixtures', '../../packages/playwright-core/lib/coreBundle'].includes(specifier))
          return {url:new URL('../tools/reference-electron.mjs', import.meta.url).href, shortCircuit:true};
      }
      // Only a permission-locked list command may inspect the original
      // Electron fixture's exports. No device or browser is launched here.
      if (action === 'list' && process.permission && specifier === 'playwright' &&
          context.parentURL.endsWith('/tests/electron/electronTest.ts'))
        return {url:new URL('../bench/node_modules/playwright-core/index.mjs',import.meta.url).href,shortCircuit:true};
      if (action === 'list' && process.permission && specifier === '@playwright/test' &&
          (context.parentURL.includes('/tests/config/') || context.parentURL.endsWith('/tests/mcp/fixtures.ts')))
        return {url:new URL('../tools/reference-base.mjs', import.meta.url).href,shortCircuit:true};
      // Keep the extension's own harness and socket peers. Only the MCP
      // base fixture belongs to the Blood test host.
      if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
          context.parentURL.includes('/.reference/playwright/tests/extension/')) {
        if (specifier === './harness' || specifier === './extension-fixtures')
          return {url:new URL(specifier + '.ts', context.parentURL).href,shortCircuit:true};
        if (['../mcp/fixtures','playwright'].includes(specifier) && context.parentURL.endsWith('/extension-fixtures.ts'))
          return {url:new URL('../tools/reference-extension.mjs',import.meta.url).href,shortCircuit:true};
      }
      if (specifier === './fixtures' && !process.permission && context.parentURL === pathToFileURL(specFile).href &&
          context.parentURL.includes('/.reference/playwright/tests/mcp/') && process.env.BLOOD_UPSTREAM_REFERENCE === '1')
        return {url:new URL('../tools/reference-mcp.mjs',import.meta.url).href,shortCircuit:true};
      if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
        if (context.parentURL.endsWith('/tests/library/trace-viewer.spec.ts') && specifier === '../config/browserTest')
          return {url:new URL('../tools/reference-viewer-fixture.mjs', import.meta.url).href,shortCircuit:true};
        // Use the same Blood fixtures for nested imports as for direct suites.
        if (context.parentURL.endsWith('/tests/config/traceViewerFixtures.ts') && specifier === './baseTest')
          return {url:new URL('../tools/reference-inspector.mjs', import.meta.url).href,shortCircuit:true};
        if (context.parentURL.endsWith('/tests/extension/extension-fixtures.ts') && specifier === '../mcp/fixtures')
          return {url:new URL('../tools/reference-mcp.mjs', import.meta.url).href,shortCircuit:true};
      }
      if (eventSuite && specifier === './utils')
        return {url:new URL('./utils.ts',context.parentURL).href,shortCircuit:true};
      if ((eventSuite && specifier === '../../../packages/playwright-core/lib/coreBundle') ||
          (pageListeners && context.parentURL === specURL && specifier === '../../packages/playwright-core/lib/coreBundle'))
        return {url:new URL('../tools/reference-events.mjs',import.meta.url).href,shortCircuit:true};
      if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && action !== 'list' && context.parentURL === specURL &&
          specURL.endsWith('/tests/library/browsertype-connect.spec.ts') && specifier === '../../packages/playwright-core/lib/coreBundle')
        return {url:new URL('../tools/reference-remote-core.mjs',import.meta.url).href,shortCircuit:true};
      // Match the resolved path, including imports from nested suites.
      const source = specifier.startsWith('.') ? new URL(specifier, context.parentURL).pathname : '';
      if (context.parentURL === specURL && specURL.endsWith('/tests/library/debug-controller.spec.ts') &&
          ['../config/browserTest', '../../packages/playwright-core/lib/coreBundle'].includes(specifier))
        return {url:new URL('../tools/reference-debug-controller.mjs',import.meta.url).href,shortCircuit:true};
      if (context.parentURL === specURL && specURL.endsWith('/tests/library/browsertype-launch-selenium.spec.ts') &&
          specifier === '../../packages/playwright-core/lib/coreBundle')
        return {url:new URL('../tools/reference-oop.mjs', import.meta.url).href, shortCircuit:true};
      if (context.parentURL.includes('/tests/library/inspector/')) {
        if (['../../config/browserTest','../../config/baseTest','../../../packages/playwright-core/lib/coreBundle'].includes(specifier))
          return {url:new URL('../tools/reference-inspector.mjs',import.meta.url).href,shortCircuit:true};
        if (['./inspectorTest','./pause-helper'].includes(specifier))
          return {url:new URL(specifier + '.ts',context.parentURL).href,shortCircuit:true};
      }
      const config = source.match(/\/tests\/config\/(browserTest|debugControllerBackend|testserver|utils|errors|comparator|proxy)$/)?.[1];
      if (config === 'browserTest' || source.endsWith('/tests/page/pageTest') ||
          (source.endsWith('/tests/config/baseTest') && (context.parentURL.includes('/tests/stress/') ||
           context.parentURL.endsWith('/tests/android/androidTest.ts'))))
        return {url:new URL('../tools/reference-test.mjs',import.meta.url).href,shortCircuit:true};
      if (config === 'testserver')
        return {url:new URL('../tools/reference-server.mjs',import.meta.url).href,shortCircuit:true};
      if (config)
        return {url:new URL(specifier + '.ts',context.parentURL).href,shortCircuit:true};
      if (source.endsWith('/tests/third_party/proxy'))
        return {url:new URL(specifier + '/index.ts',context.parentURL).href,shortCircuit:true};
      if (specifier === 'debug' && context.parentURL.endsWith('/tests/third_party/proxy/index.ts'))
        return {url:new URL('../tools/reference-debug.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === 'yazl' || source.endsWith('/packages/utils/third_party/extractZip'))
        return {url:new URL('../tools/reference-zip.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === 'pngjs')
        return {url:new URL('../tools/reference-png.mjs',import.meta.url).href,shortCircuit:true};
      // The CLI family keeps its own fixture file. Only its MCP base is replaced.
      if (specifier === './cli-fixtures' && context.parentURL.includes('/tests/mcp/'))
        return {url:new URL('./cli-fixtures.ts',context.parentURL).href,shortCircuit:true};
      if (specifier === './trace-cli-fixtures' && context.parentURL.includes('/tests/mcp/'))
        return {url:new URL('../tools/reference-cli.mjs?trace',import.meta.url).href,shortCircuit:true};
      if (/\/tests\/(config\/commonFixtures|library\/videoPlayer)$/.test(source))
        return {url:new URL(specifier + '.ts',context.parentURL).href,shortCircuit:true};
      if (/\/tests\/mcp\/cli-[\w-]+(?:\.spec)?\.ts$/.test(context.parentURL)) {
        if (specifier === './fixtures' || specifier === '../../packages/playwright-core')
          return {url:new URL('../tools/reference-cli.mjs',import.meta.url).href,shortCircuit:true};
      }
      if (specifier === 'formidable')
        return next('formidable', {...context,parentURL:new URL('../bench/package.json',import.meta.url).href});
      if (specifier === '@modelcontextprotocol/sdk/client/sse.js' && context.parentURL.includes('/tests/mcp/') && !process.permission)
        return {url:new URL('../tools/reference-mcp-sse.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === '../../packages/playwright-core/lib/coreBundle' && context.parentURL.endsWith('/tests/mcp/remote-endpoint.spec.ts'))
        return {url:new URL('../tools/reference-mcp-library.mjs',import.meta.url).href,shortCircuit:true};
      if (specifier === 'playwright-core/lib/utilsBundle' && context.parentURL.endsWith('/tests/mcp/http.spec.ts'))
        return next('@modelcontextprotocol/sdk/types.js', {...context,parentURL:new URL('../tools/reference-deps/package.json',import.meta.url).href});
      if (specifier.startsWith('@modelcontextprotocol/sdk/') && context.parentURL.includes('/tests/mcp/'))
        return next(specifier, {...context,parentURL:new URL('../tools/reference-deps/package.json',import.meta.url).href});
      if (specifier === 'ws')
        return {url:new URL('../tools/reference-ws.mjs',import.meta.url).href,shortCircuit:true};
      if (/(^|\/packages\/)playwright-core\/lib\/(coreBundle|utilsBundle)(?:\.js)?$/.test(source || specifier)) {
        const name = specifier.split('/').pop().replace(/\.js$/, '');
        return {url:new URL('../bench/node_modules/playwright-core/lib/' + name + '.js',import.meta.url).href,shortCircuit:true};
      }
    }
    if (inline?.asyncLoader && (specifier === '@playwright/test' || specifier === 'playwright/test') &&
        context.conditions.includes?.('import')) return next(specifier, context);
    if (specifier === '@playwright/test' || specifier === 'playwright/test')
      return { url: new URL('./test.js', import.meta.url).href, shortCircuit: true };
    if (specifier === 'playwright' || specifier === 'playwright-core')
      return { url: new URL('./index.js', import.meta.url).href, shortCircuit: true };
    if (specifier === 'playwright/lib/common')
      return { url: new URL('../tools/reference-only-changed.mjs', import.meta.url).href, shortCircuit: true };
    // The locked upstream catalog already has a resolver for its pinned
    // packages. Looking up project tsconfigs here would both shadow that
    // resolver and probe paths outside the read-only discovery boundary.
    if (action === 'list' && process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1')
      return next(specifier, context);
    const result = resolveProject(specifier, context, project && !inline ? fastResolve(next) : next);
    if (loadingTestFile && inlineTestFiles.size && result?.url?.startsWith('file:')) {
      const target = safeRealpath(fileURLToPath(result.url.split('?')[0]));
      const current = safeRealpath(loadingTestFile);
      const importee = inlineTestFiles.get(target);
      if (importee && target !== current && context.parentURL?.startsWith('file:') &&
          !fileURLToPath(context.parentURL).includes(sep + 'node_modules' + sep)) {
        const importer = relative(inlineDiscovery.testDir, loadingTestFile);
        const imported = relative(inlineDiscovery.testDir, importee);
        throw Error('test file "' + importer + '" should not import test file "' + imported + '"');
      }
    }
    return result;
  },
  load(url, context, next) {
    if (inlineSuite && !process.permission && url.endsWith('/tests/playwright-test/ui-mode-fixtures.ts')) {
      // Preserve the pinned tree serializer and trace locator. The launch
      // fixture itself belongs to our runner, not the upstream CLI.
      const source = readFileSync(new URL(url), 'utf8');
      const start = source.indexOf('export function dumpTestTree');
      const end = source.indexOf('export const test = base');
      const trace = source.indexOf('export function traceFrame');
      if (start < 0 || end <= start || trace <= end) throw Error('Unsupported UI fixture version');
      const {stripTypeScriptTypes} = createRequire(import.meta.url)('node:module');
      return {format:'module', source:stripTypeScriptTypes(source.slice(start,end) + source.slice(trace)), shortCircuit:true};
    }
    if (action !== 'list' && url.startsWith('file:') && !url.includes('/node_modules/') && !hostFrames.some(path => url.startsWith(path + '/')) &&
        /\.[cm]?[jt]sx?$/.test(url))
      sources.set(fileURLToPath(url), readFileSync(fileURLToPath(url), 'utf8'));
    // Function.prototype.toString() in an evaluation trace reflects the
    // compiler's output. Use the pinned test distribution's actual compiler
    // when recording these fixtures, keeping the original source for stacks.
    if (!process.permission && process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
        process.env.BLOOD_TRACE_EVALUATIONS === '1' && url.endsWith('/.reference/playwright/tests/library/trace-viewer.spec.ts')) {
      const {babelTransform} = createRequire(import.meta.url)('../bench/node_modules/playwright/lib/transform/babelBundle.js');
      const filename = fileURLToPath(url);
      const result = babelTransform(readFileSync(filename, 'utf8'), filename, true, [], true);
      if (!result?.code) throw Error('Could not transform the reference trace fixture');
      process.setSourceMapsEnabled(true);
      return {format:'module', source:result.code, shortCircuit:true};
    }
    // Node's type stripping cannot compile decorators or TypeScript enums.
    if (process.env.BLOOD_UPSTREAM_URL && (url.endsWith('/.reference/playwright/tests/config/traceViewerFixtures.ts') ||
        url.endsWith('/.reference/playwright/tests/library/inspector/inspectorTest.ts') || url.endsWith('/.reference/playwright/packages/injected/src/clock.ts'))) {
      const ts = createRequire(new URL('../bench/package.json', import.meta.url))('typescript');
      const {outputText} = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext},
      });
      return {format:'module', source:outputText, shortCircuit:true};
    }
    const configModule = inline?.loadConfigModule(url, context);
    if (configModule) return configModule;
    if (inline || project || /\.[jt]sx$/.test(url)) return loadProjectModule(url, context, next);
    try {
      return next(url, context);
    } catch (error) {
      if (process.env.BLOOD_UPSTREAM_URL && url.endsWith('.ts') && error?.code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
        const ts = createRequire(new URL('../bench/package.json', import.meta.url))('typescript');
        const {outputText} = ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), {
          compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext},
        });
        return {format:'module', source:outputText, shortCircuit:true};
      }
      throw error;
    }
  },
});

// Name the tests that a fully parallel run must keep together, as Playwright
// does: a serial or default suite is one unit, tests with beforeAll or afterAll
// hooks share as few workers as possible and any other test is independent.
function parallelUnits(entries) {
  const kind = entry => {
    const suite = entry.scopes.find(scope => scope.mode === 'serial' || scope.mode === 'default');
    if (suite) return 'suite ' + suite.id;
    return entry.scopes.some(scope => scope.beforeAll.length || scope.afterAll.length) ? 'hooks' : 'test';
  };
  const size = Math.ceil(entries.filter(entry => kind(entry) === 'hooks').length / (project?.workerCount || project?.workers || project?.config?.workers || 1));
  let tests = 0, hooks = 0;
  const units = entries.map(entry => {
    const unit = kind(entry);
    return unit === 'test' ? 'test ' + tests++ : unit === 'hooks' ? 'hooks ' + Math.floor(hooks++ / size) : unit;
  });
  if (hooks < 2) return units;
  // A nested suite can interrupt a hook block. Make the whole span atomic
  // before the runner chooses lane boundaries or hands work to another host.
  const last = new Map();
  units.forEach((unit, index) => last.set(unit, index));
  for (let first = 0; first < units.length;) {
    let end = last.get(units[first]);
    for (let i = first + 1; i <= end; ++i) {
      end = Math.max(end, last.get(units[i]));
      units[i] = units[first];
    }
    first = end + 1;
  }
  return units;
}

// A forbidden .only stops the whole run. The command line explains it.
function selectProject(modules) {
  const files = writeCatalogs(project, modules);
  return project.forbidOnly && files.some(file => file.focused) ? files.map(({path}) => ({path, titles:[]})) : files;
}
function fillCatalog(results, modules) {
  const byPath = new Map(results.map(result => [result.path, result]));
  for (const [i, {path, titles}] of selectProject(modules).entries()) {
    if (!modules[i].entries.size) byPath.get(path).error = 'No test titles returned';
    const entries = titles.map(title => modules[i].entries.get(title));
    const units = parallelUnits(entries);
    byPath.get(path).titles = entries.map((entry, index) => ({
      title:titles[index], locks:declaredLocks(entry),
      retries:maxRetries(entryRetries(project, entry)),
      repeats:Object.keys(project.planned?.[path]?.[titles[index]] ?? {}).map(Number),
      worker:getEffectivePool(entry, projectUse).workerSignature(), unit:units[index],
    }));
  }
}

const projectTitles = () => selectProject([{path:specFile, entries:registry}])[0].titles;

// Point at the second test and name the place of the first one.
// One error per wrong declaration, each with its own place in the source.
function explainLoadError(error) {
  const name = relative(project.rootDir, specFile);
  const problems = error?.problems ?? error?.duplicates?.map(({title, first, second}) =>
    'Error: duplicate test title "' + title + '", first declared in ' + name + ':' + first?.line + '\n    at ' + specFile + ':' + second.line + ':' + second.column);
  if (!problems) return error;
  writeFileSync(recordPath(project.resultsDir, specFile, 'problems'), JSON.stringify(problems));
  return Object.assign(Error(), {name:'', stack:problems.join('\n')});
}

function checkFixtures() {
  const problems = new Set();
  for (const entry of registry.values()) {
    for (const problem of fixtureProblems(getEffectivePool(entry, projectUse), entry, specFile, projectUse)) problems.add(problem);
    // A project cannot switch workers inside a suite. Built-in options start a new browser instead.
    for (const scope of entry.scopes.slice(1)) for (const options of scope.useOverrides) for (const name of Object.keys(options)) {
      const fixture = entry.pool.get(name);
      if (fixture?.scope === 'worker' && fixture.location)
        problems.add('Cannot use({ ' + name + ' }) in a describe group, because it forces a new worker.\n' +
          'Make it top-level in the test file or put in the configuration file.\n' + inspect(options));
    }
  }
  if (problems.size) throw Object.assign(Error([...problems].join('\n')), {problems:[...problems]});
}

if (project?.changed) trackImports();

async function loadSpec() {
  resolveProject.validate(specFile);
  if (await inline?.loadModule(specFile)) return finishDiscovery();
  // Loading .cts through the ESM translator gives it a require function
  // which bypasses synchronous resolution hooks in Node 25.
  if (/\.c[jt]s$/.test(specFile) || ((inline || project?.testMcp) && !/\.m[jt]s$/.test(specFile))) {
    // The ESM-to-CJS translator bypasses module hooks in nested require().
    // Synchronous loading still supports ES modules without top-level await.
    try { createRequire(import.meta.url)(specFile); }
    catch (error) {
      if (error.code !== 'ERR_REQUIRE_ASYNC_MODULE') throw error;
      await import(pathToFileURL(specFile).href);
    }
  } else await import(pathToFileURL(specFile).href);
  await finishDiscovery();
  if (!project) return;
  checkFixtures();
  // Checking resolves the options of test.use(), which can reveal wrong declarations.
  await finishDiscovery();
}

function formatErrors(errors) {
  if (!errors.length) return '';
  if (inline) return inline.formatErrors(errors);
  if (!process.env.BLOOD_UPSTREAM_URL)
    return failures(errors).map(error => diagnosticText(serialize(error))).join('\n\n').slice(0, 65536);
  if (errors.length === 1) return inspect(errors[0], { depth: 4 }).slice(0, 65536);
  return inspect(new AggregateError(errors, 'Multiple errors'), { depth: 4 }).slice(0, 65536);
}

// A call which timed out fails once more when its page closes.
const lateErrors = info => info._clock.lateErrors.splice(0).filter(error => !info._reported?.has(error));

// Upstream specs launch `playwright.chromium` directly. Never let that start Chromium in a Blood Browser run.
const upstreamPlaywright = (playwright, engine) => engine === 'blood' ? {...playwright, chromium:engines.blood} : playwright;

// A spec may change the driver, executable or browser environment at import time.
function launchEnvironment() {
  return JSON.stringify([process.env, process.cwd(), engines[engine].executablePath()]);
}

// Registration IDs are process-local. Only the built-in worker pool is
// comparable across direct files discovered in different processes.
function catalogItem(title) {
  const entry = registry.get(title);
  const signature = getEffectivePool(entry, projectUse).workerSignature();
  const worker = signature === baseTest._pool.workerSignature() ? 'base' : JSON.stringify([specFile, signature]);
  return { title, locks: declaredLocks(entry), worker };
}

class WorkerSession {
  constructor(engineName) {
    this.engineName = engineName;
    this.browser = null;
    this.browserLaunchPromise = null;
    this.fixtureRunner = new FixtureRunner();
    this.activeScopes = [];
    this.sharedContexts = new Map();
    this.skippedScopes = new Map();
    this.workerModifiers = new Map();
    this.failedSerialScopes = new Set();

    this.fixtureRunner.setExternal('browserName', engineName);
    const upstream = buildUpstreamFixtures(engineName);
    if (project || inline || upstream) {
      let playwright = upstream ? upstreamPlaywright(engines, engineName) : engines;
      if (inline || project) {
        const persistent = type => async (directory, options) => {
          const defaults = this.attemptInfo?._contextDefaults;
          const context = await type.launchPersistentContext(directory, {...defaults?.options, ...options});
          if (defaults) {
            try { context._stopTestCapture = await defaults.capture(context); }
            catch (error) { await context.close().catch(() => {}); throw error; }
          }
          return context;
        };
        playwright = {...engines, ...Object.fromEntries(['chromium', 'firefox', 'webkit', 'blood'].map(name =>
          [name, {...engines[name], launchPersistentContext:persistent(engines[name])}]))};
      }
      this.fixtureRunner.setExternal('playwright', playwright);
      this.fixtureRunner.setExternal('_launchBrowser', (options, engine) => this.ensureBrowser(options, engine));
      this.fixtureRunner.setExternal('browserType', engines[engineName]);
    }
    this.fixtureRunner.setExternalLoader('browser', () => this.ensureBrowser({}));
    if (upstream) {
      this.fixtureRunner.setExternal('createUserDataDir', async () => {
        const dir = mkdtempSync(resolvePath(realpathSync(tmpdir()), 'blood-profile-'));
        (this.outputDirs ??= []).push(dir);
        return dir;
      });
      this.fixtureRunner.setExternal('trace', 'off');
      for (const [key, value] of Object.entries(upstream)) {
        this.fixtureRunner.setExternal(key, value);
      }
    }
  }

  async ensureBrowser(options, engine = this.engineName) {
    if (this.engineName === 'blood' && process.env.BLOOD_UPSTREAM_URL) engine = 'blood';
    if (this.prelaunched && (engine !== this.engineName || !plain(engine, options) || this.prelaunched !== launchEnvironment())) {
      this.prelaunched = false;
      const pending = this.browserLaunchPromise;
      this.browserLaunchPromise = null;
      const existing = this.browser ?? await pending?.catch(() => null);
      this.browser = null;
      await existing?.close().catch(() => {});
    }
    if (this.browser?.isConnected()) {
      this.prelaunched = false;
      return this.browser;
    }
    if (project && this.browser) {
      this.browser = null;
      this.browserLaunchPromise = null;
    }
    if (!this.browserLaunchPromise) {
      if (!['chromium', 'firefox', 'webkit', 'blood'].includes(engine))
        throw new Error(`Unexpected browserName "${engine}", must be one of "chromium", "firefox", "webkit" or "blood"`);
      const launcher = engines[engine];
      const fixture = this.attemptInfo?._reportStep?.('fixture', 'Fixture "browser"',
        getActiveTestContext()?.activeStep ?? this.attemptInfo._phase);
      const connection = inline && (inline.use?.connectOptions ??
        (process.env.PW_TEST_CONNECT_WS_ENDPOINT && {wsEndpoint:process.env.PW_TEST_CONNECT_WS_ENDPOINT}));
      const launch = fixture && this.attemptInfo._reportStep('pw:api', connection ? 'connect' : 'Launch browser', fixture.record, null);
      this.browserLaunchPromise = (async () => {
        if (process.env.BLOOD_UPSTREAM_REFERENCE === '1')
          this.proxy ??= await (await import('../tools/reference-egress.mjs')).referenceProxy(specFile);
        if (process.env.BLOOD_UPSTREAM_URL) {
          if (!options || typeof options !== 'object' || Array.isArray(options))
            throw TypeError('Reference launchOptions must be an object');
          options = {...options};
          for (const key of Object.keys(options)) {
            if (!['args', 'ignoreDefaultArgs', 'slowMo', 'firefoxUserPrefs', 'env'].includes(key))
              throw Error('Unsupported reference launchOptions.' + key);
          }
          // Keep the blocking proxy authoritative even for fixture overrides.
          if (this.proxy && options.args?.length)
            throw Error('Reference proxy does not support custom launch arguments');
        }
        if (connection) {
          const {wsEndpoint, timeout, headers} = connection;
          let browser;
          try {
            if (!/^wss?:\/\//.test(wsEndpoint))
              throw Error('Expected a local WebSocket endpoint for ' + (URL.parse(wsEndpoint)?.origin ?? 'connectOptions'));
            browser = await launcher.connect(wsEndpoint, {timeout, headers});
          } catch (error) {
            throw Error('browserType.connect: ' + error.message.replace(/^connect: /, ''), {cause:error});
          }
          this.browser = browser;
          for (const pair of browser._connectionAttachments ?? []) {
            const split = pair.indexOf('=');
            if (split > 0) this.attemptInfo.attachments.push({
              name:pair.slice(0, split), contentType:'text/plain', body:Buffer.from(pair.slice(split + 1)),
            });
          }
          if (process.env.DEBUG?.split(',').includes('pw:browser'))
            for (const log of browser._connectionLogs ?? []) console.error(log);
          return browser;
        }
        const browser = await launcher.launch(this.proxy ? {...options, _referenceProxyPort:this.proxy.port} : options);
        try { await this.proxy?.verify(browser); }
        catch (error) {
          await browser.close().catch(() => {});
          throw error;
        }
        if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && this.servers &&
            specURL.endsWith('/.reference/playwright/tests/library/playwright-client.spec.ts')) {
          const {bindFixturePages} = await import('../tools/reference-browser-client.mjs');
          const origin = this.servers.server.PREFIX;
          browser._bindFixturePages = options => bindFixturePages(browser, origin, options);
        }
        this.browser = browser;
        return browser;
      })().then(browser => {
        launch?.end();
        fixture?.end();
        return browser;
      }, error => {
        launch?.end(error);
        fixture?.end(error);
        throw error;
      });
    }
    return this.browserLaunchPromise;
  }

  async allHook(kind, hook, pool, info, errors) {
    // All-hooks get a short, independent fixture scope. Never attach a
    // normal per-test page or context to an entire suite.
    const invoke = () => runWithTestContext({info, steps:[]}, async () => {
      const step = info._reportStep?.('hook', hook.title || kind + ' hook', undefined, hook.location);
      // Fixtures of the hook belong to its step.
      const within = callback => step ?
        runWithTestContext({info, steps:[], activeStep:step.record}, callback) : callback();
      const outer = info._allHook;
      info._allHook = kind;
      let failure, skip = false;
      try {
        const args = await within(async () => {
          await this.fixtureRunner.setupTestAuto(pool, info, true);
          return (await this.fixtureRunner.resolveArguments(pool, hook.deps, {hookName:kind, info})).args;
        });
        await runCallback(info, kind, () => within(() => hook.fn(args, info)), hook.location);
      } catch (error) {
        if (error instanceof SkipSignal) skip = true;
        else {
          failure = error;
          errors.push(error);
          if (error instanceof CallbackTimeout) errors.push(...interruptedCalls(info, info._abortReason ?? error.message));
        }
      } finally {
        const failed = await within(() => this.fixtureRunner.teardownScope('test', info));
        errors.push(...failed);
        step?.end(failure ?? failed[0]);
        info._allHook = outer;
      }
      if (kind === 'afterAll') info._attachErrorContext?.(errors);
      return skip;
    });
    return info._clock ? info._clock.isolated(kind, hook.location, invoke) : invoke();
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
      parallelIndex: Number(process.env.TEST_PARALLEL_INDEX || 0),
      repeatEachIndex: 0,
      attach(name, options = {}) { this.attachments.push({ name, ...options }); },
    };
    while (this.activeScopes.length > targetCount) {
      const scope = this.activeScopes.pop();
      this.skippedScopes.delete(scope.id);
      this.workerModifiers.delete(scope.id);
      const scopesUpTo = [...this.activeScopes, scope];
      for (const hook of scope.afterAll) {
        const hookPool = getScopePool(hook.pool, scopesUpTo, projectUse);
        await this.allHook('afterAll', hook, hookPool, hookInfo, teardownErrors);
      }
      for (const [context, owner] of this.sharedContexts) {
        if (owner !== scope) continue;
        this.sharedContexts.delete(context);
        try { await context.close(); } catch (error) { teardownErrors.push(error); }
      }
    }
  }

  interrupt() {
    this.interrupted = true;
    if (!this.attemptInfo) return;
    this.attemptInfo._abortReason = 'Test ended.';
    this.attemptInfo._clock?.interrupt();
  }

  async shutdown(info = this.lastInfo) {
    const errors = [];
    await this.closeActiveScopes(0, info, errors);
    errors.push(...await this.fixtureRunner.teardownScope('worker', undefined, info));
    if (info?._clock) errors.push(...lateErrors(info));
    if (this.browserLaunchPromise && !this.browser) {
      await this.browserLaunchPromise.catch(() => {});
    }
    if (this.browser) {
      const step = info?._phase && info._reportStep?.('fixture', 'Fixture "browser"');
      try {
        await this.browser.close();
        step?.end();
      } catch (error) {
        step?.end(error);
        errors.push(error);
      }
      this.browser = null;
      this.browserLaunchPromise = null;
    }
    // The pinned browserType fixture allows launching independent browsers.
    // A worker must release those processes even if the spec never closed them.
    for (const browser of [...(fixtureBrowsers ?? [])]) {
      try { await browser.close(); } catch (error) { errors.push(error); }
    }
    if (this.proxy) {
      try { await this.proxy.close(); } catch (error) { errors.push(error); }
      this.proxy = undefined;
    }
    if (this.servers) {
      try { await this.servers.stop(); } catch (e) { errors.push(e); }
      this.servers = undefined;
    }
    // Windows may release profile locks after the browser process exits.
    for (const dir of this.outputDirs || [])
      await rm(dir, {recursive:true, force:true, maxRetries:process.platform === 'win32' ? 6 : 0});
    this.outputDirs = [];
    this.referenceOutput = undefined;
    return errors;
  }

  invoke(title, retry, options) {
    return withSelectorScope(async () => {
      const result = await this.runCase(title, retry, options);
      if (project) {
        flushChildren?.();
        const info = this.lastInfo;
        info._captures.finish(result);
        recordStop(title, result, options.repeat);
        const interrupted = info._clock?.interrupted && info.status === 'timedOut';
        if (interrupted) info.status = 'interrupted';
        const errors = flatten(failures(result.errors)).map(plainTimeout).filter(error => !interrupted || !error.message?.endsWith(INTERRUPTED));
        writeAttempt(project.resultsDir, info, this.engineName, title, errors, initialEnv);
        const {testId, retry, duration, status, expectedStatus, annotations, timeout, attachments} = info;
        // The MCP host has no plan and learns the full title from the event.
        const label = project.testMcp && (project.name ? '[' + project.name + '] › ' : '') +
          relative(project.testDir, info.file) + ':' + info.line + ':' + info.column + ' › ' + title;
        journal({testId, retry, ...(label && {key:JSON.stringify([project.id, info.file, label, retry])}), finished:true, duration, status, expectedStatus, unexpected:info._unexpected, annotations, timeout, details:errors,
          attachments:attachments.map(({body, ...item}) => ({...item, body:body?.toString('base64')}))});
        const kept = project.preserveOutput !== 'never' && (project.preserveOutput !== 'failures-only' || !result.ok);
        if (!kept && info._ownOutput) rmSync(info._ownOutput, {recursive:true, force:true});
      }
      return result;
    });
  }

  async runCase(testTitle, testRetry, { singleRun = false, nextTitle, notifySlow, repeat = 0 } = {}) {
    const entry = registry.get(testTitle);
    if (!entry) throw new Error(project ? 'Test not found in the worker process. Make sure test title does not change.' : 'Test changed since discovery: ' + testTitle);

    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && !eventSuite && !pageListeners && !inlineSuite && !unitSuite && !locatorSuite && !selectorRegistration) {
      if (!this.servers) {
        const loopback = specURL.includes('/.reference/playwright/tests/android/') ? '10.0.2.2' : undefined;
        if (loopback) this.fixtureRunner.setExternal('loopback', loopback);
        this.servers = await (await import('../tools/reference-server.mjs')).createServers(/(?:proxy|client-certificates|cli-codegen-csharp|connect-over-cdp)\.spec\.ts$/.test(specFile), loopback);
        this.fixtureRunner.setExternal('server',this.servers.server);
        this.fixtureRunner.setExternal('httpsServer',this.servers.httpsServer);
        this.fixtureRunner.setExternal('proxyServer',this.servers.proxyServer);
        this.fixtureRunner.setExternal('socksPort',this.servers.socksPort);
        this.fixtureRunner.setExternal('playwright', upstreamPlaywright((await import('../tools/reference-playwright.mjs')).playwright, this.engineName));
      }
      this.servers.reset();
    }
    if (selectorRegistration)
      this.fixtureRunner.setExternal('playwright', upstreamPlaywright((await import('../tools/reference-playwright.mjs')).playwright, this.engineName));
    if (project?.planned) entry.planned = project.planned[specFile]?.[testTitle]?.[repeat] ?? [];
    const pool = getEffectivePool(entry, projectUse);
    const info = buildTestInfo(entry, {
      title: testTitle,
      retry: testRetry,
      file: specFile,
      // Upstream image baselines are stored per known browser name.
      browserName: process.env.BLOOD_UPSTREAM_URL && this.engineName === 'blood' ? 'chromium' : this.engineName,
    });
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && !project && !inlineSuite) {
      // Worker hooks can share files across attempts without writing into the source tree.
      Object.defineProperty(info.project, 'outputDir', {enumerable:true, get:() => {
        if (!this.referenceOutput) {
          this.referenceOutput = mkdtempSync(resolvePath(realpathSync(tmpdir()), 'blood-worker-'));
          (this.outputDirs ??= []).push(this.referenceOutput);
        }
        return this.referenceOutput;
      }});
    }
    // Match the pinned playwright-test project's checked-in baselines.
    if (inlineSuite && !inline && !project)
      info.snapshotDir = resolvePath(dirname(specFile), '__screenshots__', basename(specFile));
    this.attemptInfo = info;
    if (notifySlow) info._notifySlow = notifySlow;
    if (project) {
      info.project = project;
      info.config = project.config;
      info.repeatEachIndex = repeat;
      info.snapshotDir = resolvePath(project.snapshotDir, relative(project.testDir, specFile) + '-snapshots');
      info.testId = testId(project, specFile, info.titlePath, repeat);
      info.title = entry.title;
      info.tags = allTags(entry, project.config?.tags);
      info.titlePath.unshift(relative(project.testDir, specFile));
      info.line = entry.location?.line;
      info.column = entry.location?.column;
      info.timeout = entry.scopes.findLast(s => s.timeout !== undefined)?.timeout ?? project.timeout;
      info._captures = captures(info, artifactsDir);
      info._steps = [];
      Object.defineProperty(info, '_rebaselines', {value:project.rebaselines});
      reportAttempt(info, pool.get('trace')?.value);
    }
    if (project || inline) engines.selectors.setTestIdAttribute(pool.get('testIdAttribute')?.value ?? 'data-testid');
    inline?.configure(info, entry);
    if (inline) {
      const rel = info.project?.testDir ? relative(info.project.testDir, specFile) : '';
      if (rel && info.titlePath[0] !== rel) info.titlePath.unshift(rel);
    }
    if (inline || project) {
      if (!info._reportStep) {
        // Lightweight non-emitted step tree so step.titlePath sees enclosing
        // expect() and test.step() titles even without a custom reporter.
        // Skip built-in web-first matchers so expect.js keeps their direct
        // caller stack frame instead of capturing runWithTestContext.
        const webMatcher = /^Expect "(?:not |soft |poll )*(?:toBeVisible|toBeHidden|toBeEnabled|toBeDisabled|toBeEditable|toBeChecked|toBeFocused|toBeEmpty|toBeAttached|toBeInViewport|toHaveText|toContainText|toHaveValue|toHaveValues|toHaveAttribute|toHaveClass|toContainClass|toHaveCSS|toHaveId|toHaveCount|toHaveJSProperty|toHaveAccessibleName|toHaveAccessibleDescription|toHaveAccessibleErrorMessage|toHaveRole|toHaveTitle|toHaveURL|toMatchAriaSnapshot)"$/;
        Object.defineProperty(info, '_stepTracker', { value: [] });
        Object.defineProperty(info, '_stepMap', { value: new WeakMap() });
        Object.defineProperty(info, '_reportStep', {
          value(category, title, parent) {
            if (category === 'expect' && webMatcher.test(title)) return { record: null, end() {} };
            const trackedParent = parent ? (info._stepMap.get(parent) ?? (parent._tracked ? parent : null)) : null;
            const record = { category, title, steps: [], _tracked: true };
            const children = trackedParent ? (trackedParent.steps ??= []) : info._stepTracker;
            children.push(record);
            return { record, end() {} };
          },
        });
      }
    }
    if (inline || project) {
      Object.defineProperty(info, '_clock', {value:new CallbackClock(info, this.progress, inline?.debug)});
      if (this.interrupted) this.interrupt();
      Object.defineProperty(info, '_pendingAssertions', {value:new Set()});
      this.lastInfo = info;
    }
    if (!project && !inline) {
      info.testId = testId({testDir:dirname(specFile), id:this.engineName}, specFile, info.titlePath, repeat);
    }
    // Allocate on first use. Each worker and retry owns a unique directory.
    // Only the conformance harness produces disposable, temporary files.
    let output;
    Object.defineProperty(info, 'outputDir', {get: () => info.outputPath()});
    info.outputPath = (...segments) => {
      if (!output) {
        if (inline) {
          output = inline.outputPath(info);
        } else if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
          // A child started here sees the actual path via process.cwd()
          // even when tmpdir() uses a symlink, such as /var on macOS.
          output = mkdtempSync(resolvePath(realpathSync(tmpdir()), 'blood-reference-'));
          (this.outputDirs ??= []).push(output);
          // golden.spec.ts asserts the directory names of its upstream project.
          if (specURL.endsWith('/tests/playwright-test/golden.spec.ts')) {
            output = attemptDirectory(info, {testDir:dirname(specFile), outputDir:resolvePath(output, 'test-results'), id:'playwright-test'}, specFile);
            mkdirSync(output, {recursive:true});
          }
        } else {
          if (project) {
            output = attemptDirectory(info, project, specFile);
            // Titles such as "a b" and "a-b" share one name, and so do a-b.spec.ts and a/b.spec.ts.
            // The first test of a run keeps it, later ones get their own, so that no test removes the files of another.
            const base = output;
            mkdirSync(dirname(base), {recursive:true});
            const namespace = realpathSync(dirname(base));
            for (let n = 0; ; ++n) {
              const claim = join(project.claimDir ?? project.resultsDir, 'output-' + fileHash(join(namespace, basename(output))));
              try { writeFileSync(claim, info.testId, {flag:'wx'}); break; }
              catch (error) {
                if (error.code !== 'EEXIST') throw error;
                if (readFileSync(claim, 'utf8') === info.testId) break;
                output = base + '-' + fileHash(info.testId).slice(0, 5) + (n ? '-' + n : '');
              }
            }
            info._ownOutput = output;
            mkdirSync(output, {recursive:true});
          } else {
            const root = resolvePath('test-results'), label = testTitle.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 80);
            mkdirSync(root, {recursive:true});
            output = mkdtempSync(resolvePath(root, label + '-' + this.engineName + '-' + info.retry + '-'));
          }
        }
      }
      const file = resolvePath(output, ...segments);
      if (file !== output && !file.startsWith(output + sep))
        throw Error('The outputPath is not allowed outside of the parent directory. Please fix the defined path.\noutputPath: ' + segments.join(sep));
      return info._localFile ? info._localFile(file) : file;
    };
    if (info.annotations.some(a => a.type === 'slow')) {
      markSlow(info);
    }

    // Declared skip / fixme / static skip modifier: do not launch browser or run hooks.
    const declaredSkip = info.expectedStatus === 'skipped' || getDeclaredSkip(entry);
    if (declaredSkip) {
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

    if (project && stopRecords(entry, repeat).some(({path}) => (readRecord(path)?.title ?? testTitle) !== testTitle)) {
      info.status = 'skipped';
      info.duration = Date.now() - info._startedAt;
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
    if ((inline || project) && typeof pool.get('trace')?.fn === 'function')
      setupErrors.push(Error('"trace" option cannot be a function'));
    const teardownErrors = [];
    let blocked = 0;
    let bodyError = null;
    const interrupted = [];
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
      teardownErrors.push(...await this.fixtureRunner.teardownScope('worker', undefined, info));
      if (project || process.env.BLOOD_UPSTREAM_URL) {
        this.browser = null;
        this.browserLaunchPromise = null;
      }
    }

    const isWorkerModifier = mod => mod.deps.every(name => pool.get(name)?.scope === 'worker');
    const applyModifier = annotation => {
      info.annotations.push({...annotation});
      if (annotation.type === 'skip' || annotation.type === 'fixme') {
        info.expectedStatus = 'skipped';
        skipped = true;
      } else if (annotation.type === 'fail') info.expectedStatus = 'failed';
      else if (annotation.type === 'slow') markSlow(info);
    };
    const evaluateModifier = async (mod, scope) => {
      inline?.pendingModifier(mod);
      try {
        const args = (await this.fixtureRunner.resolveArguments(pool, mod.deps, {scope, info})).args;
        if (!await runCallback(info, mod.type, () => mod.condition(args), mod.location)) return;
        const {condition, deps, ...annotation} = mod;
        return annotation;
      } finally { inline?.pendingModifier(); }
    };
    // A worker-only condition runs once before beforeAll. A beforeAll skip
    // and its original location are inherited by subsequent tests.
    for (let i = 0; i < common && !skipped; ++i) {
      const id = entry.scopes[i].id;
      for (const annotation of this.workerModifiers.get(id) ?? []) applyModifier(annotation);
      if (this.skippedScopes.has(id)) applyModifier(this.skippedScopes.get(id));
    }

    const runCtx = { info, steps: [] };
    const before = info._reportStep?.('hook', 'Before Hooks', undefined, null);
    if (before) info._phase = before.record;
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
            const inherited = [];
            this.workerModifiers.set(scope.id, inherited);
            for (const mod of scope.modifiers) {
              if (typeof mod.condition !== 'function' || !isWorkerModifier(mod)) continue;
              try {
                const evaluate = () => evaluateModifier(mod, 'worker');
                const annotation = info._clock ? await info._clock.isolated(mod.type, mod.location, evaluate) : await evaluate();
                if (annotation) {
                  inherited.push(annotation);
                  applyModifier(annotation);
                }
              } catch (error) {
                if (error instanceof SkipSignal) {
                  this.skippedScopes.set(scope.id, info.annotations.at(-1));
                  skipped = true;
                } else setupErrors.push(error);
              }
              if (skipped || setupErrors.length) break;
            }
            if (skipped) break;
            for (const hook of scope.beforeAll) {
              const hookPool = getScopePool(hook.pool, scopesUpTo, projectUse);
              const from = info.annotations.length;
              const existing = new Set(this.browser?.contexts());
              const skip = await this.allHook('beforeAll', hook, hookPool, info, setupErrors);
              if (inline || project) for (const context of this.browser?.contexts() ?? []) {
                if (!existing.has(context)) {
                  this.sharedContexts.set(context, scope);
                  context._hasSuiteTeardown = scope.afterAll.length > 0;
                }
              }
              if (skip) {
                this.skippedScopes.set(scope.id, info.annotations.at(-1));
                skipped = true;
                break;
              }
              inherited.push(...info.annotations.slice(from));
            }
            if (setupErrors.length) blocked = i + 1;
            if (skipped || setupErrors.length > 0) break;
          }
        }

        // A test fixture may change per attempt, so evaluate its conditions
        // afresh before any beforeEach hook.
        if (!skipped && !setupErrors.length && !teardownErrors.length) {
          for (const scope of entry.scopes) {
            for (const mod of scope.modifiers) {
              if (typeof mod.condition !== 'function' || isWorkerModifier(mod)) continue;
              try {
                const annotation = await evaluateModifier(mod, 'test');
                if (annotation) applyModifier(annotation);
              } catch (error) {
                if (error instanceof SkipSignal) skipped = true;
                else setupErrors.push(error);
              }
              if (skipped || setupErrors.length) break;
            }
            if (skipped || setupErrors.length) break;
          }
        }

        // Set up test-scoped auto fixtures.
        if (!skipped && setupErrors.length === 0 && teardownErrors.length === 0) {
          try {
            await this.fixtureRunner.setupTestAuto(pool, info);
            traceLiveRequests(info);
            for (const context of this.sharedContexts.keys()) {
              if (!context.isClosed() && !context._stopTestCapture && info._contextDefaults)
                context._stopTestCapture = await info._contextDefaults.capture(context);
            }
          } catch (error) {
            if (error instanceof SkipSignal) skipped = true;
            else setupErrors.push(error);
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
                for (const hook of scope.beforeEach) {
                  if (info._clock?.exhausted()) return;
                  const hookPool = getScopePool(hook.pool, entry.scopes, projectUse);
                  // Fixtures which only the hook needs belong to its step.
                  const step = info._reportStep?.('hook', hook.title || 'beforeEach hook', undefined, hook.location);
                  const within = callback => step ?
                    runWithTestContext({info, steps:[], activeStep:step.record}, callback) : callback();
                  let hookArgs;
                  try {
                    hookArgs = (await within(() => this.fixtureRunner.resolveArguments(hookPool, hook.deps, {
                      scope: 'test',
                      hookName: 'beforeEach',
                      info,
                    }))).args;
                  } catch (error) {
                    step?.end(error);
                    if (error instanceof SkipSignal) skipped = true;
                    else setupErrors.push(error);
                    return;
                  }
                  try {
                    try {
                      await runCallback(info, 'beforeEach', () => within(() => hook.fn(hookArgs, info)), hook.location);
                    } catch (error) { step?.end(error); throw error; }
                    finally { step?.end(); }
                  } catch (error) {
                    if (error instanceof SkipSignal) {
                      skipped = true;
                      return;
                    }
                    setupErrors.push(error);
                    if (error instanceof CallbackTimeout) interrupted.push(...interruptedCalls(info, info._abortReason ?? error.message));
                    if (!info._clock) return;
                  }
                }
              }

              if (setupErrors.length) return;
              // When only the built-in page fixture needs context, create both in one driver round trip.
              info._pageOnly = Boolean(
                entry.deps.includes('page') &&
                entry.scopes.every(s => s.beforeEach.length === 0) &&
                !pool.get('context')?.superReg &&
                !pool.get('page')?.superReg &&
                !pool.reaches([...entry.deps, ...pool.autoFixtures('test').map(r => r.name)], 'context', 'page')
              );
              let testArgs;
              try {
                testArgs = (await this.fixtureRunner.resolveArguments(pool, entry.deps, {
                  scope: 'test',
                  info,
                })).args;
              } catch (error) {
                if (error instanceof SkipSignal) skipped = true;
                else setupErrors.push(error);
                return;
              }

              before?.end();
              if (before) info._phase = undefined;
              try {
                // A bare call keeps our objects out of the stack.
                const {callback} = entry;
                await runCallback(info, 'test', () => callback(testArgs, info));
              } catch (error) {
                if (error instanceof SkipSignal) {
                  skipped = true;
                } else {
                  bodyError = error || Error(String(error));
                  // Collect these before teardown closes the page.
                  if (info.status === 'timedOut') {
                    interrupted.push(...[...info._pendingAssertions ?? []].map(report => report()));
                    interrupted.push(...interruptedCalls(info, info._abortReason ?? error.message));
                  }
                }
              }
            });
          } catch (error) {
            softFailure = error;
          }

          if (softFailure) {
            if (setupErrors.length > 0) {
              setupErrors.push(softFailure);
            } else {
              // A hard error or a late skip must not erase earlier soft failures.
              skipped = false;
              if (bodyError) {
                info.errors.push(bodyError);
                bodyError = groupedErrors(info.errors, 'Multiple assertion failures');
              } else bodyError = softFailure;
            }
          }
        }
      });
    } finally {
      before?.end(setupErrors[0]);
      if (before) info._phase = undefined;
      const after = info._reportStep?.('hook', 'After Hooks', undefined, null);
      if (after) info._phase = after.record;
      // Teardown sees the real body status and gets a fresh test budget.
      if (info._clock) {
        info.duration = info._clock.duration;
        info.error ??= setupErrors[0] ?? bodyError ?? teardownErrors[0];
        if (info.error && !info.errors.length) info.errors.push(info.error);
        if (info._reportError && info.error instanceof Error) {
          info.errors = info.errors.map(error => {
            const data = info._reportError(error);
            // Plain Error.message has no name prefix. Keep it enumerable for fixtures.
            if (error instanceof Error && error.cause === undefined) data.message = error.message;
            return data;
          });
          info.error = info.errors[0];
        }
        if (info.status !== 'timedOut')
          info.status = info.error ? 'failed' : skipped ? 'skipped' : 'passed';
        info._clock.startCleanup();
      }
      // Run afterEach hooks in inner-to-outer scope order, FIFO within each scope.
      if (ranBeforeEachOrBody) {
        if (entry.scopes.some(s => s.afterEach.length > 0))
          await info._captures?.snapshot?.();
        try {
          await runWithTestContext(runCtx, () =>
            withSoftAssertions(async () => {
              for (let i = entry.scopes.length - 1; i >= 0; i--) {
                const scope = entry.scopes[i];
                for (const hook of scope.afterEach) {
                  if (info._clock?.exhausted()) return;
                  const hookPool = getScopePool(hook.pool, entry.scopes, projectUse);
                  try {
                    const hookArgs = (await this.fixtureRunner.resolveArguments(hookPool, hook.deps, {
                      scope: 'test',
                      hookName: 'afterEach',
                      info,
                    })).args;
                    const step = info._reportStep?.('hook', hook.title || 'afterEach hook', undefined, hook.location);
                    try {
                      await runCallback(info, 'afterEach', () => step ?
                        runWithTestContext({info, steps:[], activeStep:step.record}, () => hook.fn(hookArgs, info)) :
                        hook.fn(hookArgs, info), hook.location);
                    } catch (error) { step?.end(error); throw error; }
                    finally { step?.end(); }
                  } catch (error) {
                    if (!(error instanceof SkipSignal)) {
                      teardownErrors.push(error);
                      if (info._clock) {
                        info.error ??= error;
                        info.errors.push(error);
                        if (info.status !== 'timedOut') info.status = 'failed';
                      }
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

      // Capture the last live page of a failed inline fixture before teardown.
      // An unavailable or already closed page must not mask the original failure.
      if ((inline || project) && bodyError && info.expectedStatus !== 'failed' && this.browser?.isConnected()) {
        const page = this.browser.contexts().flatMap(context => context.pages()).findLast(page => !page.isClosed());
        if (page) {
          try { info._failureSnapshot = await page._failureAriaSnapshot({timeout:1000, signal:AbortSignal.timeout(1000)}); }
          catch { /* No accessible document. */ }
        }
      }

      // Tear down test-scoped fixtures in reverse dependency order.
      teardownErrors.push(...await this.fixtureRunner.teardownScope('test', info));

      const failed = [...setupErrors, ...(bodyError ? [bodyError] : []), ...teardownErrors];
      if (failed.length && (info.expectedStatus !== 'failed' || setupErrors.length || teardownErrors.length))
        info._attachErrorContext?.([...failed, ...interrupted]);

      // Close any leftover contexts created manually on the shared browser.
      if (this.browser && this.browser.isConnected()) {
        for (const owned of this.browser.contexts()) {
          try {
            if (this.sharedContexts.has(owned)) {
              // Close this attempt's recording, but leave the suite's pages for afterAll.
              const stop = owned._stopTestCapture;
              owned._stopTestCapture = undefined;
              await stop?.();
            } else await owned.close();
          } catch (error) {
            teardownErrors.push(error);
          }
        }
      }
      info._captures?.finishAllRequests?.();

      const failing = () => setupErrors.length || teardownErrors.length || info.status === 'timedOut' ||
        Boolean(bodyError) !== (info.expectedStatus === 'failed' && !skipped);
      // In single-run mode, tear down afterAll hooks, worker fixtures, and browser now
      // so teardown failures affect the single-run exit code.
      if (singleRun) {
        teardownErrors.push(...await this.shutdown(info));
      } else if (nextTitle !== undefined) {
        // With a known group boundary, attach afterAll errors to the last
        // test of this suite rather than to the following unrelated test.
        const retiring = failing() || info._clock?.retire;
        const nextScopes = retiring ? [] : registry.get(nextTitle)?.scopes ?? [];
        let keep = 0;
        while (keep < this.activeScopes.length && this.activeScopes[keep] === nextScopes[keep]) ++keep;
        await this.closeActiveScopes(keep, info, teardownErrors);
      }
      // The worker ends after a failure. Its cleanup is part of the attempt.
      const retired = project && !singleRun && failing();
      if (retired) await this.closeActiveScopes(0, info, teardownErrors);
      after?.end(teardownErrors[0]);
      if (after) info._phase = undefined;
      if (retired) {
        const cleanup = info._reportStep?.('hook', 'Worker Cleanup', undefined, null);
        if (cleanup) info._phase = cleanup.record;
        const errors = await this.shutdown(info);
        teardownErrors.push(...errors);
        cleanup?.end(errors[0]);
        if (cleanup) info._phase = undefined;
      }
    }

    info.duration = info._clock?.duration ?? Date.now() - info._startedAt;
    if (info._clock) teardownErrors.push(...lateErrors(info));
    const unhandled = info._clock?.unhandledError;
    if (unhandled && info.expectedStatus === 'failed') {
      // A detached promise can reject during an asynchronous teardown.
      // Only move that exact error. Independent fixture failures still fail.
      const index = teardownErrors.indexOf(unhandled);
      if (index >= 0) teardownErrors.splice(index, 1);
      bodyError ??= unhandled;
    }
    if (info.status === 'timedOut') {
      const errors = [...setupErrors, ...(bodyError ? [bodyError] : []), ...interrupted, ...teardownErrors];
      info.errors.push(...interrupted.map(error => info._reportError?.(error) ?? error));
      return {ok:false, status:'timedOut', errors, blocked};
    }

    // Genuine setup or teardown failures can never be hidden by skip or expected failure.
    if (setupErrors.length > 0 || teardownErrors.length > 0) {
      const allErrors = [
        ...setupErrors,
        ...(bodyError ? [bodyError] : []),
        ...teardownErrors,
      ];
      info.status = 'failed';
      if (info.expectedStatus === 'failed') info._unexpected = true;
      info.errors = [...new Set([...allErrors, ...info.errors])];
      info.error = allErrors[0];
      for (const serialScope of getSerialScopes(entry)) {
        this.failedSerialScopes.add(serialScope.id);
      }
      return { ok: false, errors: allErrors, blocked };
    }

    if (skipped) {
      info.status = 'skipped';
      return { ok: true, status: 'skipped', errors: [] };
    }

    if (info.expectedStatus === 'failed') {
      if (bodyError) {
        info.status = 'failed';
        if (!info.errors.length) info.errors = [bodyError];
        info.error = info.errors[0];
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
      const stepInterrupted = info._interruptedStepErrors ?? [];
      if (!info.errors.length) info.errors = [bodyError, ...stepInterrupted];
      info.error = info.errors[0];
      for (const serialScope of getSerialScopes(entry)) {
        this.failedSerialScopes.add(serialScope.id);
      }
      return { ok: false, errors: [bodyError, ...stepInterrupted] };
    }

    info.status = 'passed';
    return { ok: true, errors: [] };
  }
}

// Text stays readable in reports, any other bytes arrive unchanged.
function streamData(chunk, encoding) {
  if (typeof chunk === 'string' && (typeof encoding !== 'string' || /^utf-?8$/i.test(encoding))) return {text:chunk};
  const data = Buffer.from(chunk, typeof encoding === 'string' ? encoding : undefined);
  return isUtf8(data) ? {text:data.toString()} : {buffer:data.toString('base64')};
}

// A failure ends its serial groups, a broken beforeAll the group it belongs to.
// The next tests run in a new worker, so it learns from files what they lost.
// shortcut: retries repeat only the failed test, Playwright repeats the whole serial group. Needs the scheduler.
function stopRecords(entry, repeat = 0) {
  return entry.scopes.map((scope, i) => ({scope, path:recordPath(project.resultsDir, 'stopped', specFile, engine, repeat, i,
    entry.scopes.slice(0, i + 1).map(({title, location}) => [title, location?.line, location?.column]))}));
}
function recordStop(title, {ok, blocked}, repeat) {
  for (const [i, {scope, path}] of stopRecords(registry.get(title), repeat).entries()) {
    const setup = i === blocked - 1;
    if (!ok && (setup || scope.mode === 'serial')) writeFileSync(path, JSON.stringify({title, setup}), {mode:0o600});
    // A retry which passes frees the rest of the group.
    else if (ok && readRecord(path)?.title === title) rmSync(path);
  }
}

let flushChildren;

// A reused worker keeps the JS module and browser, never a test context.
// Keep user logs out of the parent protocol, even for callbacks that run late.
async function serve() {
  const signalExit = process.stderr.write.bind(process.stderr);
  const write = process.stdout.write.bind(process.stdout);
  const logs = new AsyncLocalStorage();
  let activeOutput, session;
  // Late output still belongs to the attempt which caused it.
  const owners = new WeakMap();
  // Keep the journal byte-exact. Only the compact report decodes chunks to text.
  const decoders = new WeakMap();
  function flushText(output) {
    for (const [stream, decoder] of Object.entries(decoders.get(output) ?? {}))
      output[stream] += decoder.end().slice(0, Math.max(0, 262144 - output[stream].length));
    decoders.delete(output);
  }
  for (const stream of ['stdout', 'stderr']) {
    const original = process[stream].write.bind(process[stream]);
    process[stream].write = (chunk, encoding, callback) => {
      const current = isWorkerTeardown() ? activeOutput : logs.getStore();
      if (inline && (!current || current === activeOutput)) inline.log(stream, chunk, encoding, !!current);
      if (!current && project?.liveFile) {
        if (!project.liveQuiet) journal({stream, ...streamData(chunk, encoding)});
        const done = typeof encoding === 'function' ? encoding : callback;
        if (done) queueMicrotask(done);
        return true;
      }
      if (!current && !inline) {
        return stream === 'stderr'
          ? original(chunk, encoding, callback)
          : process.stderr.write(chunk, encoding, callback);
      }
      if (!inline && current && current[stream].length < 262144) {
        const remaining = 262144 - current[stream].length;
        const bounded = typeof chunk === 'string' ? chunk.slice(0, remaining) : chunk.subarray(0, remaining);
        if (!decoders.has(current)) decoders.set(current, {});
        const decoder = decoders.get(current)[stream] ??= new StringDecoder('utf8');
        const text = typeof bounded === 'string' ? decoder.end() + bounded : decoder.write(bounded);
        current[stream] += text.slice(0, remaining);
        const owner = owners.get(current) ?? session?.attemptInfo;
        if (!project?.liveQuiet) journal({stream, testId:owner?.testId, retry:owner?.retry, ...streamData(bounded, encoding)});
      }
      const done = typeof encoding === 'function' ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    };
  }
  if (project) flushChildren = captureChildOutput(project.resultsDir);
  let loadError;
  try { if (path) await loadSpec(); }
  catch (error) {
    if (!project) throw error;
    loadError = {error:explainLoadError(error)};
  }
  // A grouped worker may visit multiple files with compatible fixtures.
  // Cache their registries separately, just like their Node module instances.
  const modules = new Map();
  async function switchModule(file) {
    if (!file) return;
    file = resolvePath(file);
    if (file === specFile) return;
    inline?.selectFile(file);
    modules.set(specFile, new Map(registry));
    resetRegistry();
    specFile = file;
    selectSpec(specFile);
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      globalThis.__filename = specFile;
      globalThis.__dirname = specFile.endsWith('/.reference/playwright/tests/library/playwright-client.spec.ts')
        ? fileURLToPath(new URL('../tools/installation/tests/library/', import.meta.url))
        : dirname(specFile);
      if (!specURL.includes('/tests/extension/')) globalThis.require = createRequire(specFile);
    }
    if (modules.has(file)) {
      for (const [title, entry] of modules.get(file)) registry.set(title, entry);
    } else await loadSpec();
  }
  session = new WorkerSession(engine);
  delete process.env.BLOOD_PRELAUNCH;
  if (canStart) {
    session.prelaunched = launchEnvironment();
    session.ensureBrowser({}).catch(() => {});
  }
  let closing = false;
  const workerErrors = [];
  const stopCapture = (inline || project) && captureWorkerErrors(workerErrors);
  if (inline) session.progress = ms => { if (!closing) write('!' + Math.min(ms, 20000) + '\n'); };
  try {
    const inputs = createInterface({ input: process.stdin, crlfDelay: Infinity });
    // The runner gives up on a test by closing the pipe before its reply.
    if (inline) inputs.on('close', () => { if (activeOutput) inline.interrupt(); });
    if (project) process.on('SIGINT', () => {
      session.interrupt();
      inputs.close();
    });
    for await (const line of inputs) {
      const request = JSON.parse(line);
      if (request.discover) {
        if (loadError) throw loadError.error;
        let titles = inline ? inline.titles(registry) : listTitles();
        const beforeFilter = titles.length;
        if (project) {
          titles = projectTitles();
        }
        const items = titles.map(catalogItem);
        write(JSON.stringify({ ok: true, filtered: Boolean((project || beforeFilter) && !items.length), titles: items }) + '\n');
        continue;
      }
      if (request.discoverProject) {
        const files = [], loaded = [];
        for (const path of request.discoverProject) {
          resetRegistry();
          inline?.selectFile(path);
          specFile = resolvePath(path);
          selectSpec(specFile);
          try {
            loadingTestFile = path;
            try { await loadSpec(); }
            finally { loadingTestFile = undefined; }
            modules.set(specFile, new Map(registry));
            if (inline) {
              files.push({ path, titles: inline.titles(registry), error: '' });
            } else {
              loaded.push({path, entries:modules.get(specFile)});
              files.push({path, titles:[], error:''});
            }
          } catch (error) {
            if (inline?.recordLoadError(error, registry))
              files.push({ path, titles: inline.titles(registry), error: '' });
            else files.push({ path, titles: [], error: inspect(error, { depth: 4 }).slice(0, 65536) });
          }
        }
        if (project) fillCatalog(files, loaded);
        write(JSON.stringify({ ok: true, files }) + '\n');
        continue;
      }
      const { title: testTitle, retry: testRetry, file, next, repeat } = request;
      hooks.testsAhead = request.ahead;
      const output = { title: testTitle, retry: testRetry, ok: true, stdout: '', stderr: '' };
      activeOutput = output;
      try {
        // A file can load during discovery and still fail in a worker.
        if (loadError) throw loadError.error;
        await switchModule(file);
        // A late callback from a previous test must not extend the next attempt.
        if (project) session.progress = ms => {
          if (!closing && activeOutput === output) write('#' + ms + '\n');
        };
        const notifySlow = inline || project ? undefined : () => {
          if (activeOutput === output) write('!');
        };
        const result = await logs.run(output, () => session.invoke(testTitle, testRetry, {nextTitle: next, notifySlow, repeat}));
        if (session.attemptInfo) owners.set(output, session.attemptInfo);
        if (result.blocked) output.blocked = result.blocked;
        if (inline) {
          if (session.lastInfo?._clock?.retire) output.retire = true;
          // The worker ends after a failure. Its cleanup still belongs to this trace.
          output.stderr += inline.record(undefined, result.ok, result.errors, !result.ok || output.retire);
          if (!result.ok) output.retry_limit = inline.retryLimit(result.errors);
        } else if (!result.ok && session.attemptInfo?._hasNonRetriableError) output.retry_limit = 0;
        else if (!result.ok && project) output.retry_limit = retryLimit(entryRetries(project, registry.get(testTitle)), failures(result.errors));
        if (session.browser && !session.browser.isConnected()) {
          throw new Error('A reused test closed the shared browser');
        }
        output.ok = result.ok;
        if (result.status) output.status = result.status;
        flushText(output);
        if (!inline && result.errors.length > 0) {
          output.stderr += formatErrors(result.errors);
        }
      } catch (err) {
        flushText(output);
        output.ok = false;
        output.stderr += inspect(err, { depth: 4 }).slice(0, 65536);
        if (project) writeFileSync(recordPath(project.resultsDir, resolvePath(file ?? specFile), engine, testTitle, repeat ?? 0, testRetry),
          JSON.stringify({errors:[plainTimeout(serialize(err))]}), {mode:0o600});
      }
      if (!inline) activeOutput = undefined;
      activeOutput = undefined;
      write(JSON.stringify(output) + '\n');
      if (!output.ok || output.retire) break;
    }
  } finally {
    closing = true;
    const tail = { stdout: '', stderr: '' };
    activeOutput = inline ? tail : undefined;
    const cleanup = session.lastInfo?.status === 'failed' || session.lastInfo?.status === 'timedOut' ?
      session.lastInfo._reportStep?.('hook', 'Worker Cleanup', undefined, null) : undefined;
    if (cleanup) session.lastInfo._phase = cleanup.record;
    const shutdownErrors = inline ? await logs.run(tail, () => session.shutdown()) : await session.shutdown();
    cleanup?.end(shutdownErrors[0]);
    if (cleanup) session.lastInfo._phase = undefined;
    if (inline) {
      await new Promise(resolve => setImmediate(resolve));
      stopCapture();
      shutdownErrors.push(...workerErrors);
      if (shutdownErrors.length) tail.workerErrors = shutdownErrors.map(error => formatErrors([error]));
      inline.record(tail);
      // Finish the protocol before retiring the isolated process. Pending
      // timers belonging to an aborted test must not delay the next host.
      await new Promise(resolve => write('', resolve));
      await new Promise(resolve => signalExit('!', resolve));
      process.exit(shutdownErrors.length ? EXIT_WORKER_ERROR : process.exitCode ?? 0);
    }
    if (project) {
      await new Promise(resolve => setImmediate(resolve));
      flushChildren(true);
      stopCapture();
      shutdownErrors.push(...workerErrors);
    }
    if (shutdownErrors.length > 0 && project?.liveFile) {
      const {workerIndex, parallelIndex} = session.lastInfo ?? {};
      for (const error of flatten(failures(shutdownErrors)).map(plainTimeout))
        journal({type:'error', error, workerIndex, parallelIndex, project:project.id});
      process.exitCode = 1;
    } else if (shutdownErrors.length > 0) {
      process.stderr.write(formatErrors(shutdownErrors) + '\n');
      process.exitCode = 1;
    }
    // Upstream clock fixtures leave native ticking timers in the disposable host.
    // Timers and handles of a test which gave up must not delay the next worker either.
    // End only after fixture teardown and flushing the final protocol result.
    if (project || process.env.BLOOD_UPSTREAM_REFERENCE === '1' &&
        specURL.includes('/.reference/playwright/tests/library/unit/')) {
      await new Promise(resolve => write('', resolve));
      await new Promise(resolve => signalExit('', resolve));
      process.exit(process.exitCode ?? 0);
    }
  }
}

async function listProject() {
  const STDERR_BUFFER_LIMIT = 65536;
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  const bufferedStderr = [];
  let bufferedBytes = 0;
  for (const stream of ['stdout', 'stderr']) {
    process[stream].write = (chunk, encoding, callback) => {
      if (inline) inline.log(stream, chunk, encoding);
      else if (stream === 'stderr' && bufferedBytes < STDERR_BUFFER_LIMIT) {
        let buf;
        if (Buffer.isBuffer(chunk)) {
          buf = chunk;
        } else if (chunk instanceof Uint8Array) {
          buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        } else {
          const enc = typeof encoding === 'string' && Buffer.isEncoding(encoding) ? encoding : 'utf8';
          buf = Buffer.from(String(chunk), enc);
        }
        const remaining = STDERR_BUFFER_LIMIT - bufferedBytes;
        if (buf.byteLength > 0 && remaining > 0) {
          let take = Math.min(buf.byteLength, remaining);
          const truncated = buf.byteLength > remaining;
          if (truncated && take > 0 && buf[take - 1] >= 0x80) {
            let start = take - 1;
            while (start > 0 && take - start < 4 && (buf[start] & 0xc0) === 0x80) start -= 1;
            const lead = buf[start];
            const seqLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
            if (take - start < seqLen) take = start;
          }
          if (take > 0) bufferedStderr.push(Buffer.from(buf.subarray(0, take)));
          bufferedBytes = truncated ? STDERR_BUFFER_LIMIT : bufferedBytes + take;
        }
      }
      const done = typeof encoding === 'function' ? encoding : callback;
      if (done) queueMicrotask(done);
      return true;
    };
  }
  let exitingOnCrash = false;
  const handleCrash = error => {
    if (exitingOnCrash) return;
    exitingOnCrash = true;
    process.exitCode = 1;
    process.stderr.write = writeErr;
    const crashLine = Buffer.from(inspect(error, { depth: 4 }) + '\n', 'utf8');
    const payload = bufferedStderr.length ? Buffer.concat([...bufferedStderr, crashLine]) : crashLine;
    const exitNow = () => process.exit(1);
    setTimeout(exitNow, 5000).unref();
    writeErr(payload, exitNow);
  };
  process.once('uncaughtException', handleCrash);
  process.once('unhandledRejection', handleCrash);
  const results = [], modules = [];
  for (const path of [specFile, ...process.argv.slice(7)]) {
    if (exitingOnCrash) return;
    resetRegistry();
    inline?.selectFile(path);
    specFile = path;
    try {
      loadingTestFile = path;
      try { await loadSpec(); }
      finally { loadingTestFile = undefined; }
      if (exitingOnCrash) return;
      if (project) modules.push({path, entries:new Map(registry)});
      results.push({path, titles:inline ? inline.titles(registry) : [], error:''});
    } catch (error) {
      if (exitingOnCrash) return;
      if (inline?.recordLoadError(error, registry))
        results.push({path, titles:inline.titles(registry), error:''});
      else results.push({path, titles:[], error:inspect(project ? explainLoadError(error) : error, {depth:4}).slice(0, 65536)});
    }
  }
  if (project) fillCatalog(results, modules);
  // Allow already-pending unhandledRejection notifications to fire before
  // committing the catalog, without letting beforeExit runners abort discovery.
  await new Promise(resolve => setImmediate(resolve));
  if (exitingOnCrash) return;
  await new Promise(resolve => write(JSON.stringify(results), resolve));
  if (exitingOnCrash) return;
  // Exit cleanly once the JSON catalog is flushed so files that import
  // side-effecting frameworks (e.g. `node:test`) cannot fail discovery at beforeExit.
  process.exit(process.exitCode ?? 0);
}

async function listBatch() {
  console.log = console.error;
  const results = [];
  for (const path of [specFile, ...process.argv.slice(7)]) {
    resetRegistry();
    specFile = resolvePath(path);
    selectSpec(specFile);
    if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') {
      globalThis.__filename = specFile;
      globalThis.__dirname = dirname(specFile);
      if (!specURL.includes('/tests/extension/')) globalThis.require = createRequire(specFile);
    }
    try {
      await loadSpec();
      let titles = listTitles();
      const beforeFilter = titles.length;
      if (project) {
        titles = projectTitles();
      }
      const items = titles.map(catalogItem);
      results.push({ path, titles: items, filtered: Boolean(beforeFilter && !items.length), error: '' });
    } catch (error) {
      results.push({ path, titles: [], filtered: false, error: inspect(error, { depth: 4 }).slice(0, 65536) });
    }
  }
  process.stdout.write(JSON.stringify(results));
}

if (action === 'project-list' && (inline || project)) {
  await listProject();
} else if (action === 'list-batch') {
  await listBatch();
} else if (action === 'serve') {
  await serve();
} else {
  if (action === 'list') console.log = inline ? (...args) => inline.log('stdout', format(...args) + '\n') : console.error;
  await loadSpec();
  if (action === 'list') {
    let titles = inline ? inline.titles(registry) : listTitles();
    const beforeFilter = titles.length;
    if (project) {
      titles = projectTitles();
    }
    if (!inline && process.argv[7] === 'catalog') titles = titles.map(catalogItem);
    process.stdout.write(beforeFilter && !titles.length ? 'null' : JSON.stringify(titles));
  } else {
    const session = new WorkerSession(engine);
  delete process.env.BLOOD_PRELAUNCH;
  if (canStart) {
    session.prelaunched = launchEnvironment();
    session.ensureBrowser({}).catch(() => {});
  }
    let result;
    const workerErrors = [];
    if (project) captureWorkerErrors(workerErrors);
    try {
      result = await session.invoke(title, retry, { singleRun: true, repeat:Number(process.argv[7] ?? 0) });
    } catch (error) {
      const shutdownErrors = await session.shutdown();
      const allErrors = [error, ...shutdownErrors];
      process.stderr.write(formatErrors(allErrors) + '\n');
      process.exit(1);
    }
    if (workerErrors.length) {
      result.ok = false;
      result.errors.push(...workerErrors);
    }
    if (result.errors.length > 0) {
      process.stderr.write(formatErrors(result.errors) + '\n');
    }
    if (result.status === 'skipped') {
      process.exitCode = EXIT_SKIPPED;
    } else if (result.status === 'expectedFailure') {
      process.exitCode = EXIT_EXPECTED_FAILURE;
    } else if (result.status === 'unexpectedPass') {
      const exhausted = project && Number(retry) >= retryLimit(entryRetries(project, registry.get(title)), failures(result.errors));
      process.exitCode = exhausted ? EXIT_FINAL_UNEXPECTED_PASS : EXIT_UNEXPECTED_PASS;
    } else if (!result.ok) {
      const exhausted = project && retry >= retryLimit(entryRetries(project, registry.get(title)), failures(result.errors));
      process.exitCode = session.attemptInfo?._hasNonRetriableError || exhausted ? EXIT_NO_RETRY : 1;
    }
  }
}
