// Private, single-platform compatibility packages for the installation suite.
// Package only Bloodwright sources and the current build. No upstream runtime.
import { execFileSync } from 'node:child_process';
import { readdirSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
export const reference = join(root, '.reference/playwright');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const version = json(join(reference, 'package.json')).version;
const engines = ['chromium', 'firefox', 'webkit'];

// Keep macOS AppleDouble metadata out of npm archives. Yarn Classic can
// stall while resolving these extra entries in local package tarballs.
function archive(file, dir, folder) {
  execFileSync('tar', ['-czf', file, '-C', dir, folder], {env:{...process.env, COPYFILE_DISABLE:'1'}});
}

export function packages(dir) {
  const paths = Object.create(null);
  // The working client can import newly added files before they are committed.
  const sources = readdirSync(join(root, 'client'), {recursive:true, withFileTypes:true})
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name).slice(root.length + 1))
    .filter(file => /^client\/(?:cli\/|recorder\/|third_party\/|fixtures\/)?[^/]+\.(?:[cm]?js|d\.ts|json|md|html)$/.test(file));
  const stage = join(dir, 'package');
  function pack(name, manifest, populate) {
    mkdirSync(stage, {recursive:true});
    const write = (file, source) => writeFileSync(join(stage, file), source);
    mkdirSync(join(stage, 'types'));
    write('types/package.json', '{"type":"commonjs"}');
    populate(write);
    write('package.json', JSON.stringify({name, version, private:true, type:'module', main:'index.js', types:'types/index.d.ts', ...manifest}));
    const file = join(dir, name.replace('@','').replace('/', '-') + '.tgz');
    archive(file, dir, 'package');
    rmSync(stage, {recursive:true});
    paths[name] = file;
  }
  const dependency = name => ({[name]:'file:' + paths[name]});
  const cli = () => cpSync(join(import.meta.dirname, 'cli.mjs'), join(stage, 'cli.mjs'));
  const library = write => {
    write('index.js', "export * from 'playwright-core/index.js';\nexport { default } from 'playwright-core/index.js';\n");
    write('types/index.d.ts', "export * from 'playwright-core';\n");
  };
  pack('playwright-core', {bin:{'playwright-core':'cli.mjs'}}, write => {
    for (const file of ['LICENSE','NOTICE','package.blood','form-test','api/api'])
      cpSync(join(root, file), join(stage, file.split('/').at(-1)));
    // CommonJS consumers on TS 5.2 cannot import declarations classified as ESM.
    for (const file of sources) {
      const dest = join(stage, file.endsWith('.d.ts') ? file.replace('client/', 'types/') : file);
      mkdirSync(dirname(dest), {recursive:true});
      cpSync(join(root, file), dest);
    }
    cpSync(join(reference, 'packages/playwright-core/src/tools/skills/playwright-component-testing'),
      join(stage, 'playwright-component-testing'), {recursive:true});
    for (const file of ['download.mjs', 'browser-archives.mjs'])
      cpSync(join(import.meta.dirname, file), join(stage, file));
    mkdirSync(join(stage, 'lib'));
    cpSync(join(import.meta.dirname, 'driver.mjs'), join(stage, 'lib/coreBundle.js'));
    cpSync(join(import.meta.dirname, 'browsers.mjs'), join(stage, 'browsers.mjs'));
    cli();
    cpSync(join(import.meta.dirname, 'library.mjs'), join(stage, 'index.js'));
  });
  pack('playwright', {dependencies:dependency('playwright-core'), bin:{playwright:'cli.mjs'}}, write => {
    library(write);
    cli();
    cpSync(join(root, 'runner/runner'), join(stage, 'runner'));
    write('test.js', "import './index.js';\nexport * from 'playwright-core/client/test.js';\nexport { default } from 'playwright-core/client/test.js';\n");
  });
  pack('@playwright/test', {dependencies:dependency('playwright')}, write => {
    write('types/index.d.ts', "export * from 'playwright-core/types/test.js';\nexport { default } from 'playwright-core/types/test.js';\n");
    mkdirSync(join(stage, 'reporter'));
    write('reporter/package.json', '{"type":"commonjs","types":"index.d.ts"}');
    write('reporter/index.d.ts', "export type * from 'playwright-core/types/test.js';\n");
    write('index.js', "export * from 'playwright/test.js';\nexport { default } from 'playwright/test.js';\n");
  });
  for (const engine of engines) {
    for (const browserOnly of [true, false]) {
      const name = (browserOnly ? '@playwright/browser-' : 'playwright-') + engine;
      const dependencies = dependency(browserOnly ? 'playwright-core' : 'playwright');
      pack(name, {dependencies, scripts:{install:'node install.js'}}, write => {
        write('install.js', "import { install } from 'playwright-core/browsers.mjs';\nawait install([" + JSON.stringify(engine) + "], true);\n");
        if (browserOnly) { write('index.js', 'export {};\n'); write('types/index.d.ts', 'export {};\n'); }
        else library(write);
      });
    }
  }
  return paths;
}

// Pin development tools separately. Strip lifecycle scripts, including esbuild's
// network fallback. Its matching native binary is already in the lockfile.
export function toolPackages(dir, names, hasCompiler) {
  const paths = [];
  function add(name, base = import.meta.dirname, dependencies) {
    const source = join(base, 'node_modules', name);
    const manifest = json(join(source, 'package.json'));
    const file = join(dir, name.replace('@','').replace('/', '-') + '-' + manifest.version + '.tgz');
    const stage = join(dir, 'package');
    cpSync(source, stage, {recursive:true});
    if (dependencies) manifest.dependencies = dependencies;
    delete manifest.scripts;
    delete manifest.optionalDependencies;
    writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest));
    archive(file, dir, 'package');
    rmSync(stage, {recursive:true});
    paths.push(file);
    return 'file:' + file;
  }
  if (names.includes('esbuild@0.28.1')) {
    add('esbuild');
    add('@esbuild/' + process.platform + '-' + process.arch);
  }
  if (names.includes('typescript@5.2.2')) {
    add('typescript');
    const undici = add('undici-types');
    add('@types/node', import.meta.dirname, {'undici-types':undici});
  }
  if (names.includes('@playwright/test') && !names.includes('typescript@5.2.2')) {
    if (!hasCompiler) add('typescript', join(root, 'bench'));
    add('json5', join(root, 'bench'));
  }
  return paths;
}

export function packPlugin(cwd, registry) {
  const source = join(reference, 'tests/installation/playwright-test-plugin');
  const stage = join(cwd, 'plugin-build');
  mkdirSync(stage);
  for (const file of ['index.ts', 'tsconfig.json', 'package.json']) cpSync(join(source, file), join(stage, file));
  const result = join(registry, 'playwright-test-plugin.tgz');
  try {
    execFileSync(process.execPath, [join(root, 'bench/node_modules/typescript/bin/tsc'),
      '--typeRoots', join(root, 'bench/node_modules/@types')], {cwd:stage, timeout:10000});
    archive(result, cwd, 'plugin-build');
  } catch (error) {
    throw Error(error.message + '\n' + error.stdout);
  } finally { rmSync(stage, {recursive:true, force:true}); }
  return result;
}
