import { execFile, execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { builds, directory } from './browsers.mjs';
import { cdns } from './browser-archives.mjs';
import { packages, packPlugin, reference, toolPackages } from './packages.mjs';

const scripts = join(reference, 'tests/installation/fixture-scripts');
const versionScript = join(reference, 'utils/workspace.js');
const binaries = new Set(['playwright', 'playwright-core', 'tsc', 'esbuild']);
const fixtures = new Set(['sanity.js', 'sanity-electron.js', 'driver-client.js', 'driver-client-sigint.js', 'browser-only.js', 'screencast.js', 'inspector-custom-executable.js', 'validate-dependencies-skip-executable-path.js',
  'read-json-report.js', 'esm-playwright-test.mjs', 'esm-playwright.mjs',
  ...['chromium','firefox','webkit'].map(engine => 'esm-playwright-' + engine + '.mjs')]);

function mirror() {
  const cache = resolve(process.env.PW_BROWSER_DIR || join(reference, '../browsers'));
  const allowed = new Set(Object.keys(builds).map(directory));
  return createServer((request, response) => {
    const name = request.url.slice(1);
    if (!allowed.has(name) || !existsSync(join(cache, name, 'INSTALLATION_COMPLETE'))) {
      response.writeHead(404).end();
      return;
    }
    const tar = spawn('tar', ['-cf', '-', '-C', join(cache, name), '.'], {stdio:['ignore','pipe','inherit']});
    response.on('close', () => tar.kill());
    tar.on('error', () => response.destroy());
    tar.on('close', code => code === 0 ? response.end() : response.destroy());
    tar.stdout.pipe(response, {end:false});
  });
}

function run(cmd, args, cwd, env, expectError) {
  return new Promise((ok, fail) => {
    const timeout = env.BLOOD_BROWSER_REFERENCE ? 1200000 : args.includes('install') ? 55000 : 22000;
    const child = execFile(cmd, args, {cwd, env, maxBuffer:4 << 20, timeout, killSignal:'SIGKILL'},
      (error, stdout, stderr) => {
        const output = stdout + stderr;
        if (error && (error.signal || typeof error.code !== 'number')) return fail(error);
        if (!!error !== !!expectError)
          return fail(Error([cmd, ...args].join(' ') + ' exited ' + child.exitCode + '\n' + output));
        ok(output);
      });
  });
}

export async function workspace(root, isolateBrowsers = true, allowGlobalInstall = false) {
  const git = (...args) => execFileSync('git', ['-C', reference, ...args], {encoding:'utf8'}).trim();
  if (git('rev-parse', 'HEAD') !== '4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd')
    throw Error('Expected the pinned Playwright fixture checkout');
  git('diff', '--exit-code', 'HEAD', '--', 'utils/workspace.js', 'tests/installation', 'packages/playwright-core/src/tools/skills/playwright-component-testing');
  root = realpathSync(root);
  const cwd = join(root, 'workspace');
  const registry = join(root, 'registry');
  const browsers = join(root, 'browsers');
  mkdirSync(cwd);
  const local = packages(registry);
  writeFileSync(join(registry, '.registry.json'), JSON.stringify(local));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({name:'installation', private:true}));
  for (const file of [...fixtures, 'electron-app.js', 'esm.mjs', 'sample.spec.js', 'failing.spec.js', 'plugin.spec.ts',
    'playwright-test-types.ts', 'playwright-test-plugin-types.ts'])
    cpSync(join(scripts, file), join(cwd, file));
  const server = mirror();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const env = {
    PATH:[dirname(process.execPath), ...process.env.PATH.split(':').filter(path => path.startsWith('/') && !path.includes('node_modules/.bin'))].join(':'),
    HOME:root, TMPDIR:root, BLOOD_INSTALL_WORKSPACE:root, npm_config_cache:join(root, 'cache'), npm_config_offline:'true',
    npm_config_audit:'false', npm_config_fund:'false', npm_config_userconfig:'/dev/null',
    npm_config_globalconfig:join(root, 'empty-npmrc'), npm_config_update_notifier:'false',
    PLAYWRIGHT_BROWSERS_PATH:browsers, BLOOD_BROWSER_MIRROR:'http://127.0.0.1:' + server.address().port,
  };
  for (const key of ['LD_LIBRARY_PATH', '__EGL_VENDOR_LIBRARY_DIRS', 'LIBGL_DRIVERS_PATH', 'FONTCONFIG_FILE'])
    if (process.env[key]) env[key] = process.env[key];
  function inside(path) {
    if (!path.startsWith(root + sep) && path !== root) throw Error('Outside installation workspace: ' + path);
    return path;
  }
  const pending = new Set();
  async function exec(command, ...parts) {
    const options = typeof parts.at(-1) === 'object' ? parts.pop() : {};
    const work = inside(realpathSync(options.cwd || cwd));
    const childEnv = {...env};
    const online = process.env.BLOOD_INSTALL_PUBLIC_DOWNLOADS === '1';
    const requirePublic = () => {
      if (!online) throw Error('Public browser downloads require BLOOD_INSTALL_PUBLIC_DOWNLOADS=1');
      childEnv.BLOOD_BROWSER_REFERENCE = resolve(process.env.PW_BROWSER_DIR || join(reference, '../browsers'));
    };
    for (const [key, value] of Object.entries(options.env || {})) {
      if (key === 'PW_TEST_CDN_THAT_SHOULD_WORK' || key === 'HTTPS_PROXY') {
        if (key === 'PW_TEST_CDN_THAT_SHOULD_WORK' ? !cdns.includes(value) :
            !/^http:\/\/(?:localhost|127\.0\.0\.1):[0-9]+$/.test(value))
          throw Error('Invalid browser download setting: ' + key);
        requirePublic();
        childEnv[key] = value;
        continue;
      }
      if (online && key === 'PLAYWRIGHT_DOWNLOAD_HOST' && /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):/.test(value))
        requirePublic();
      if (key === 'ALL_PROXY' || key === 'NODE_TLS_REJECT_UNAUTHORIZED') {
        // The upstream proxy fixture uses a self-signed certificate. Trust
        // just that certificate instead of turning off verification in Node.
        const proxy = options.env.ALL_PROXY;
        if (!/^https:\/\/(?:localhost|127\.0\.0\.1):\d+$/.test(proxy) ||
            (key === 'NODE_TLS_REJECT_UNAUTHORIZED' && value !== '0'))
          throw Error('Expected the local HTTPS test proxy');
        childEnv.ALL_PROXY = proxy;
        childEnv.NODE_EXTRA_CA_CERTS = join(reference, 'tests/config/testserver/cert.pem');
        continue;
      }
      if (!['PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS', 'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD', 'PLAYWRIGHT_BROWSERS_PATH', 'HOME', 'PWDEBUG', 'DEBUG', 'PW_LANG_NAME',
        'PLAYWRIGHT_DOWNLOAD_HOST', 'PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT', 'PWTEST_CLI_IS_UNDER_TEST', 'PWTEST_CLI_EXIT_AFTER_TIMEOUT',
        'PLAYWRIGHT_JSON_OUTPUT_NAME', 'PLAYWRIGHT_DOWNLOAD_NO_PROGRESS', 'HTTP_PROXY'].includes(key))
        throw Error('Unsupported installation environment: ' + key);
      if (['PLAYWRIGHT_BROWSERS_PATH', 'HOME', 'PLAYWRIGHT_JSON_OUTPUT_NAME'].includes(key)) inside(resolve(work, value));
      childEnv[key] = value;
    }
    const [cmd, ...args] = [command, ...parts].flatMap(arg => arg.startsWith('"') && arg.endsWith('"')
      ? [arg.slice(1,-1)] : arg.trim().split(/\s+/));
    // The pinned CLI fixture creates a fresh profile beside the workspace.
    if (cmd === 'npx' && args[0] === 'playwright' && args[1] === 'codegen' && args.includes('--user-data-dir')) {
      const profile = realpathSync(args[args.indexOf('--user-data-dir') + 1]);
      if (dirname(profile) !== realpathSync(tmpdir()) || readdirSync(profile).length)
        throw Error('Expected an empty temporary profile');
      childEnv.TMPDIR = dirname(profile);
    }
    const invoke = async (program, argv) => {
      const result = run(program, argv, work, childEnv, options.expectToExitWithError);
      pending.add(result);
      try { return await result; }
      finally { pending.delete(result); }
    };
    const manager = cmd === 'yarn' || cmd === 'pnpm' ? join(import.meta.dirname, 'node_modules/.bin', cmd) : undefined;
    if (manager) {
      childEnv.XDG_CACHE_HOME = join(root, 'cache');
      childEnv.XDG_DATA_HOME = join(root, 'data');
      childEnv.npm_config_node_linker = 'hoisted';
      childEnv.npm_config_registry = 'http://127.0.0.1:1/';
      if (binaries.has(args[cmd === 'pnpm' ? 1 : 0]) && (cmd === 'yarn' || args[0] === 'exec'))
        return invoke(manager, args);
    }
    if ((cmd === 'npm' && ['i','install'].includes(args[0])) || (manager && args[0] === 'add')) {
      const flags = args.slice(1).filter(arg => ['--foreground-scripts', '-D'].includes(arg));
      const names = args.slice(1).filter(arg => !flags.includes(arg));
      const files = [];
      if (names.includes('electron@42.3.3')) {
        // Only use the pre-populated, dedicated cache of the pinned installer.
        const prepared = join(reference, '../electron-install');
        cpSync(join(prepared, 'npm/_cacache'), join(env.npm_config_cache, '_cacache'), {recursive:true});
        flags.push('--ignore-scripts');
      }
      for (const name of names) {
        if (name === 'electron@42.3.3') files.push(name);
        else if (name === 'playwright-test-plugin') files.push(packPlugin(cwd, registry));
        else if (Object.hasOwn(local, name)) files.push(local[name]);
        else if (!['typescript@5.2.2','@types/node@18','esbuild@0.28.1'].includes(name))
          throw Error('Unsupported local package: ' + name);
      }
      files.push(...toolPackages(registry, names, existsSync(join(cwd, 'node_modules/typescript'))));
      if (manager) return invoke(manager, ['add', '--offline', '--ignore-scripts', ...files.map(file => 'file:' + file)]);
      return invoke('npm', ['install', '--offline', ...flags, ...files]);
    }
    if (cmd === 'npm' && args.join(' ') === 'init -y') return invoke('npm', args);
    if (cmd === join('node_modules', '.bin', 'playwright'))
      return invoke(inside(realpathSync(join(work, cmd))), args);
    if (cmd === 'npx' && args.join(' ') === 'install-electron --no') {
      const installer = inside(realpathSync(join(work, 'node_modules/.bin/install-electron')));
      if (installer !== join(work, 'node_modules/electron/install.js')) throw Error('Unexpected Electron installer');
      childEnv.electron_config_cache = join(root, 'electron-cache');
      cpSync(join(reference, '../electron-install/binary'), childEnv.electron_config_cache, {recursive:true});
      return invoke(process.execPath, [installer, '--no']);
    }
    if (cmd === 'npx' && binaries.has(args[0])) {
      // npx installs into this attempt's private cache, never a global prefix.
      if (allowGlobalInstall && args[0] === 'playwright' && !existsSync(join(cwd, 'node_modules/.bin/playwright')))
        return invoke('npx', ['--offline', '--yes', '--package=file:' + local.playwright, ...args]);
      inside(realpathSync(join(cwd, 'node_modules/.bin', args[0])));
      return invoke('npx', ['--offline', '--yes=false', ...args]);
    }
    if (cmd === 'node') {
      // Non-isolated upstream cases can launch preinstalled browser builds.
      // Only fixture readers get access to this cache, never install commands.
      if (fixtures.has(args[0]) && !isolateBrowsers && !options.env?.PLAYWRIGHT_BROWSERS_PATH && !existsSync(browsers))
        childEnv.PLAYWRIGHT_BROWSERS_PATH = resolve(process.env.PW_BROWSER_DIR || join(reference, '../browsers'));
      if ((args.length === 1 && ['test.js', 'launch.js', 'launchPersistentContext.js'].includes(args[0]) && inside(realpathSync(join(work, args[0])))) || fixtures.has(args[0]) || (args.length === 2 && args[0] === versionScript && args[1] === '--get-version') ||
          (args.length === 3 && args[0] === '--eval' && args[1] === 'console.log(JSON.stringify(require.resolve(process.argv[1])))' && local[args[2]]) ||
          (args[0] === '--unhandled-rejections=strict' && args[1] === 'node_modules/@playwright/browser-chromium/install.js'))
        return invoke(process.execPath, args);
    }
    if (cmd === 'tar' && args[0] === '-xzf' && Object.values(local).includes(args[1]) && args[2] === '-C')
      return invoke('tar', [...args.slice(0,3), inside(realpathSync(args[3]))]);
    throw Error('Unsupported installation command: ' + command);
  }
  function assertLocalPackage(name) {
    const lock = JSON.parse(readFileSync(join(cwd, 'package-lock.json')));
    const origin = lock.packages['node_modules/' + name]?.resolved;
    if (!origin?.startsWith('file:') || resolve(cwd, origin.slice(5)) !== local[name])
      throw Error('Expected local tarball for ' + name + ', got ' + origin);
  }
  return {cwd, registry, browsers, exec, assertLocalPackage, async close() {
    // A rejected Promise.all can leave other installs still extracting.
    await Promise.allSettled(pending);
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }};
}
