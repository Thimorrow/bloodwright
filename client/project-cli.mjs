// Adapt trusted Playwright configs to the native scheduler, one invocation per project.
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadProjectModule, projectResolver } from './project-resolver.mjs';
import { projectFiles } from './project-files.mjs';

const [cwd, ...args] = process.argv.slice(2);
const runner = resolve('runner/runner');
const exists = path => statSync(path, { throwIfNoEntry: false });
const configAt = dir => ['ts','js','mts','mjs','cts','cjs'].map(ext => join(dir, 'playwright.config.' + ext))
  .find(path => exists(path)?.isFile());

function run(argv, env = process.env, capture = false) {
  const result = spawnSync(runner, argv, {
    env, stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'], encoding: 'utf8', maxBuffer: 64 << 20,
  });
  if (result.error) throw result.error;
  if (result.signal) throw Error('Runner terminated by ' + result.signal);
  return result;
}

async function main() {
  const options = {
    config: { type: 'string', short: 'c' }, tsconfig: { type: 'string' },
    project: { type: 'string', multiple: true }, browser: { type: 'string' },
    workers: { type: 'string', short: 'j' }, 'fail-fast': { type: 'boolean', short: 'x' },
    ...Object.fromEntries(['filter','timeout','retries','repeat-each','max-failures','grep-invert','shard']
      .map(key => [key, {type:'string'}])),
    ...Object.fromEntries(['list','json','reuse-browser','forbid-only','pass-with-no-tests','fail-on-flaky-tests']
      .map(key => [key, {type:'boolean'}])),
  };
  // Only positional directories can trigger config execution. A filter
  // or another flag value can coincidentally name a project on disk.
  const parsed = parseArgs({args, options, allowPositionals:true, strict:false});
  const directory = parsed.positionals.find(arg => exists(resolve(cwd, arg))?.isDirectory() && configAt(resolve(cwd, arg)));
  if (args.includes('--help') || (!parsed.values.config && !parsed.values.tsconfig && !directory && !configAt(cwd)))
    return run(args).status;
  const { values, positionals } = parseArgs({args, options, allowPositionals:true});
  const selected = resolve(cwd, values.config ?? directory ?? '.');
  const configFile = exists(selected)?.isDirectory() ? configAt(selected) : selected;
  if (!configFile && values.config === undefined && values.tsconfig) {
    const forwarded = args.slice();
    const index = forwarded.findIndex(arg => arg === '--tsconfig' || arg.startsWith('--tsconfig='));
    forwarded.splice(index, forwarded[index] === '--tsconfig' ? 2 : 1);
    return run(forwarded, { ...process.env, BLOOD_TEST_TSCONFIG:resolve(cwd, values.tsconfig) }).status;
  }
  if (!configFile || !exists(configFile)?.isFile()) throw Error('No Playwright config at ' + selected);
  const dir = dirname(configFile);
  const tsconfig = values.tsconfig && resolve(cwd, values.tsconfig);
  const resolveProject = projectResolver(tsconfig);
  const hooks = registerHooks({
    load: loadProjectModule,
    resolve(name, context, next) {
      if (name === '@playwright/test' || name === 'playwright/test')
        return {url: new URL('./test.js', import.meta.url).href, shortCircuit: true};
      return resolveProject(name, context, next);
    },
  });
  let config;
  const root = process.cwd();
  const log = console.log;
  try {
    if (values.json) console.log = console.error;
    process.chdir(cwd);
    config = /\.c[jt]s$/.test(configFile) ? createRequire(import.meta.url)(configFile)
      : (await import(pathToFileURL(configFile).href)).default;
  } finally {
    console.log = log;
    process.chdir(root);
    hooks.deregister();
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw Error('Expected a Playwright config object');
  const projects = config.projects ?? [{}];
  for (const name of values.project ?? [])
    if (!projects.some(p => (p.name ?? config.name) === name)) throw Error('Unknown project ' + name);
  const paths = positionals.map(path => resolve(cwd, path));
  const report = { specs: [] };
  if (!values.list) report.stats = {expected:0, unexpected:0, flaky:0};
  const runtime = mkdtempSync(join(tmpdir(), 'blood-project-'));
  let status = 0, count = 0;
  try {
    for (const override of projects) {
      const options = { ...config, ...override };
      const name = options.name ?? '';
      if (values.project && !values.project.includes(name)) continue;
      if (options.dependencies?.length || options.teardown || config.globalSetup || config.globalTeardown || config.webServer)
        throw Error('Project dependencies, setup, teardown and webServer are unsupported');
      if (options.grep || options.grepInvert)
        throw Error('Config grep and grepInvert are unsupported');
      const use = { ...config.use, ...override.use };
      const browser = values.browser ?? use.browserName ?? use.defaultBrowserType ?? 'chromium';
      const testDir = resolve(dir, options.testDir ?? '.');
      const files = projectFiles({ ...options, testDir, respectGitIgnore: options.respectGitIgnore ?? options.testDir === undefined },
        (_, file) => !paths.length || paths.some(path => file === path || file.startsWith(path + sep)));
      if (!files.length) continue;
      const manifest = join(runtime, 'project.json');
      writeFileSync(manifest, JSON.stringify({
        cwd, configFile, configSource: tsconfig ? undefined : configFile,
        rootDir: resolve(dir, config.testDir ?? '.'), name, testDir, use, metadata: options.metadata ?? {},
        tsconfig: tsconfig ?? (config.tsconfig && resolve(dir, config.tsconfig)),
      }, (_, value) => {
        if (typeof value === 'function' || value instanceof RegExp) throw Error('Project fixture values must be JSON data');
        return value;
      }));
      const flags = { workers: options.workers, retries: options.retries, timeout: options.timeout,
        'repeat-each': options.repeatEach, 'forbid-only': config.forbidOnly, ...values, browser };
      const argv = [];
      for (const [key, value] of Object.entries(flags)) {
        if (['config','project','tsconfig'].includes(key) || value === undefined || value === false) continue;
        argv.push('--' + key + (value === true ? '' : '=' + value));
      }
      console.error('Project ' + (name || '(default)'));
      const result = run([...argv, ...files], {...process.env, BLOOD_DRIVER: process.env.BLOOD_DRIVER || resolve('form-test'), BLOOD_TEST_PROJECT: manifest}, values.json);
      status = Math.max(status, result.status);
      count++;
      if (values.json && result.stdout) {
        const part = JSON.parse(result.stdout);
        report.specs.push(...part.specs.map(spec => ({ ...spec, project: name })));
        for (const key of Object.keys(report.stats ?? {})) report.stats[key] += part.stats[key];
      }
    }
  } finally { rmSync(runtime, { recursive:true, force:true }); }
  if (values.json) console.log(JSON.stringify(report));
  if (!count && !values['pass-with-no-tests']) {
    console.error('No tests found');
    return 1;
  }
  return status;
}

try { process.exitCode = await main(); }
catch (error) { console.error(error.message); process.exitCode = 2; }
