// Process-local resolution for configs, specs and their helpers. Defer package
// exports, builtins and installed dependencies to Node.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, isBuiltin, Module } from 'node:module';
import { basename, dirname, extname, join, matchesGlob, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isCommonJS, transformModule } from './module-transform.mjs';

const require = createRequire(new URL('../bench/package.json', import.meta.url));
const file = path => statSync(path, { throwIfNoEntry: false })?.isFile();
// The same search order as Playwright, so a compiled file wins over its source.
const extensions = ['.js', '.ts', '.jsx', '.tsx', '.cjs', '.mjs', '.cts', '.mts'];
const substitutions = new Map([['.js', ['.jsx', '.ts', '.tsx']], ['.jsx', ['.tsx']], ['.mjs', ['.mts']], ['.cjs', ['.cts']]]);

function fileCandidate(path) {
  if (file(path)) return path;
  const ext = extname(path);
  for (const suffix of substitutions.get(ext) ?? []) {
    const source = path.slice(0, -ext.length) + suffix;
    if (file(source)) return source;
  }
  for (const suffix of extensions) if (file(path + suffix)) return path + suffix;
}

function candidate(path, mapped = false) {
  const match = fileCandidate(path);
  if (match) return match;
  if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    const manifest = join(path, 'package.json');
    if (file(manifest)) {
      // For mapped paths, try TypeScript sources for main before Node falls
      // back to index.js. Keep Node's directory-main fallback intact.
      if (mapped) {
        const { main } = JSON.parse(readFileSync(manifest, 'utf8'));
        if (typeof main === 'string' && main) {
          const entry = fileCandidate(resolve(path, main));
          if (entry) return entry;
        }
      }
      try { return require.resolve(path); }
      catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    }
    for (const suffix of extensions) {
      const index = join(path, 'index' + suffix);
      if (file(index)) return index;
    }
  }
}

// Absolute imports avoid re-entering the alias hook with a forced tsconfig.
const dependencies = new Map(['typescript/lib/typescript.js', 'json5'].map(name => [name, require.resolve(name)]));
const dependency = name => require(dependencies.get(name));

const styleExtensions = new Set(['.css', '.less', '.scss']);
const nativeUnsupportedTs = /(?:^|[\n;{}])[ \t]*@[A-Za-z_$]|\b(?:enum|namespace)\s+[A-Za-z_$]|\bimport\s+[A-Za-z_$][\w$]*\s*=|\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\b|\b(?:import|export)\b[^\n;]*?["'][^"'\n]+["'][ \t]*assert[ \t]*\{/;
const esmStatement = /(?:^|[\n;])[ \t]*(?:import|export)\b/;
const cjsUsage = /\b(?:require\s*\(|module\.exports|exports\b|__dirname|__filename)\b/;
const tsconfigTransformCache = new Map();
const nearestTsconfigCache = new Map();

function findNearestTsconfig(dir) {
  if (!nearestTsconfigCache.has(dir)) {
    const found = ['tsconfig.json', 'jsconfig.json'].map(name => join(dir, name)).find(file);
    nearestTsconfigCache.set(dir, found ?? (dir === dirname(dir) ? undefined : findNearestTsconfig(dirname(dir))));
  }
  return nearestTsconfigCache.get(dir);
}

function tsconfigNeedsTransform(fileName) {
  const config = findNearestTsconfig(dirname(fileName));
  if (!config) return false;
  if (!tsconfigTransformCache.has(config)) {
    const raw = readFileSync(config, 'utf8');
    // Only invoke the TypeScript compiler when tsconfig may change class-field
    // lowering or inherits settings we cannot inspect without parsing.
    const needs = /\b(?:useDefineForClassFields|extends|references)\b/.test(raw) ||
      (/"target"\s*:\s*"([^"]+)"/i.test(raw) && !/"target"\s*:\s*"(?:es202[2-9]|es20[3-9]\d|esnext)"/i.test(raw));
    tsconfigTransformCache.set(config, needs);
  }
  return tsconfigTransformCache.get(config);
}

export function fastResolve(next) {
  return (specifier, context) => {
    if (typeof specifier === 'string' && specifier.startsWith('file:') && !specifier.includes('/node_modules/') &&
        /\.ts(?:[?#]|$)/.test(specifier) && !context.conditions?.includes?.('require') && !context.conditions?.has?.('require')) {
      const target = fileURLToPath(specifier.split(/[?#]/)[0]);
      if (file(target)) return { url: specifier, format: 'module-typescript', shortCircuit: true };
    }
    return next(specifier, context);
  };
}

export function loadProjectModule(url, context, next) {
  if (!url.startsWith('file:') || url.includes('/node_modules/') || !/\.(?:[cm]?ts|tsx|jsx?|css|less|scss)$/.test(url))
    return next(url, context);
  const filePath = fileURLToPath(url);
  if (process.env.BLOOD_BUILD_EXTERNAL) {
    const patterns = JSON.parse(process.env.BLOOD_BUILD_EXTERNAL);
    if (patterns.some(p => matchesGlob(filePath, p) || (!p.includes('/') && !p.includes(sep) && matchesGlob(basename(filePath), p)))) {
      if (/\.(?:[cm]?ts|tsx)$/.test(filePath) && isCommonJS(filePath))
        return {source:readFileSync(new URL(url), 'utf8'), format:'commonjs', shortCircuit:true};
      return next(url, context);
    }
  }
  const ext = extname(filePath);
  if (styleExtensions.has(ext)) return { format: 'commonjs', source: '', shortCircuit: true };
  if (ext === '.mjs' || ext === '.cjs') return next(url, context);
  const commonjs = isCommonJS(filePath);
  if (ext === '.js') {
    if (!commonjs) return next(url, context);
    const source = readFileSync(new URL(url), 'utf8');
    if (!/\b(?:import|export)\b/.test(source)) return next(url, context);
    return transformModule(dependency('typescript/lib/typescript.js'), url, source, context) ?? next(url, context);
  }
  const source = readFileSync(new URL(url), 'utf8');
  // Use Node's native TypeScript stripping for ordinary TS modules so
  // configured projects do not pay the full TypeScript compiler startup cost.
  if ((ext === '.ts' || ext === '.mts' || ext === '.cts') && !process.env.BLOOD_INLINE_PROJECT &&
      !nativeUnsupportedTs.test(source) && !tsconfigNeedsTransform(filePath)) {
    const isRequire = context?.conditions?.includes?.('require') || context?.conditions?.has?.('require');
    if (!commonjs) return { format: 'module-typescript', source, shortCircuit: true };
    const hasEsm = esmStatement.test(source);
    const hasCjs = cjsUsage.test(source);
    if (!hasEsm && (ext === '.cts' || hasCjs)) return { format: 'commonjs-typescript', source, shortCircuit: true };
    if (ext !== '.cts' && !hasCjs && !isRequire) return { format: 'module-typescript', source, shortCircuit: true };
  }
  return transformModule(dependency('typescript/lib/typescript.js'), url, source, context) ?? next(url, context);
}

function readOptions(path, references = true) {
  // Let TypeScript handle JSONC and inherited paths without scanning the
  // project's entire include tree or resolving declaration files at runtime.
  const ts = dependency('typescript/lib/typescript.js');
  const fail = error => {
    throw Error('Failed to load tsconfig file at ' + path + ': ' + ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(path, {}, {
    ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: fail,
  });
  // 5025 is 5023 with a spelling suggestion. A newer compiler's options
  // (for example checkers) do not affect baseUrl and paths resolution.
  for (const error of parsed.errors)
    if (error.code !== 18003 && error.code !== 18002 && error.code !== 5023 && error.code !== 5025 && error.code !== 6046) fail(error);
  return [parsed.options, ...(references ? parsed.projectReferences ?? [] : [])
    .filter(ref => file(ref.path)).map(ref => readOptions(ref.path, false)[0])];
}

function alias(name, options) {
  const { paths = {}, baseUrl, pathsBasePath } = options;
  let key, capture;
  if (Object.hasOwn(paths, name)) key = name;
  else {
    for (const pattern of Object.keys(paths)) {
      const star = pattern.indexOf('*');
      if (star < 0 || (key && star <= key.indexOf('*'))) continue;
      const suffix = pattern.slice(star + 1);
      if (name.length >= pattern.length - 1 && name.startsWith(pattern.slice(0, star)) && name.endsWith(suffix)) {
        key = pattern;
        capture = name.slice(star, name.length - suffix.length);
      }
    }
  }
  if (key) for (const target of paths[key]) {
    const path = candidate(resolve(baseUrl ?? pathsBasePath, target.replace('*', () => capture ?? '')), true);
    if (path) return path;
  }
  if (baseUrl) return candidate(resolve(baseUrl, name), true);
}

// Node bypasses registerHooks() for require() in CommonJS that it loads through
// import, so apply the same resolver there. Returns a function that undoes it.
export function hookRequire(resolveModule) {
  const original = Module._resolveFilename;
  Module._resolveFilename = function(request, parent, isMain, options) {
    const parentURL = parent?.filename && !options?.paths ? pathToFileURL(parent.filename).href : undefined;
    const result = resolveModule(request, {parentURL, conditions:['node', 'require']},
      name => original.call(this, name, parent, isMain, options));
    return typeof result === 'string' ? result : fileURLToPath(result.url);
  };
  return () => { Module._resolveFilename = original; };
}

export function projectResolver(tsconfig, configFile) {
  // Node canonicalizes parent URLs even when the project root is a symlink.
  const configSource = tsconfig && configFile && file(configFile) ? realpathSync(configFile) : configFile;
  const configs = new Map(), directories = new Map();
  function nearest(dir) {
    if (!directories.has(dir)) {
      const config = ['tsconfig.json', 'jsconfig.json'].map(name => join(dir, name)).find(file);
      directories.set(dir, config ?? (dir === dirname(dir) ? undefined : nearest(dirname(dir))));
    }
    return directories.get(dir);
  }
  function validate(entry) {
    const initial = tsconfig ?? nearest(dirname(entry));
    if (!initial) return;
    const raw = readFileSync(initial, 'utf8');
    try { JSON.parse(raw); return; } catch {}
    try { dependency('json5').parse(raw); }
    catch (error) { throw Error('Failed to load tsconfig file at ' + initial + ': ' + error.message); }
  }
  function resolveModule(name, context, next) {
    const parent = context.parentURL;
    // Absolute "./x.js" imports of a ".ts" source. An existing file needs no help.
    if (parent?.startsWith('file:') && name.startsWith('/') && !file(name)) {
      const path = fileCandidate(name);
      if (path) return next(context.conditions.includes('require') ? path : pathToFileURL(path).href, context);
    }
    if (!parent?.startsWith('file:') || isBuiltin(name) || /^(?:[\w+.-]+:|#|\/)/.test(name))
      return next(name, context);
    const from = fileURLToPath(parent);
    if (from.includes(sep + 'node_modules' + sep)) return next(name, context);
    const resolved = (path, suffix = '') => next(
      context.conditions.has?.('require') || context.conditions.includes?.('require') ? path : pathToFileURL(path).href + suffix, context);
    if (name === '.' || name === '..' || name.startsWith('./') || name.startsWith('../')) {
      const url = new URL(name, parent);
      const path = candidate(fileURLToPath(url));
      if (path) return resolved(path, url.search + url.hash);
    } else {
      const config = (from === configFile || from === configSource ? undefined : tsconfig) ?? nearest(dirname(from));
      if (config) {
        if (!configs.has(config)) configs.set(config, readOptions(config));
        for (const options of configs.get(config)) {
          if (!options.allowJs && !/\.(?:[cm]?ts|tsx)$/.test(from)) continue;
          const path = alias(name, options);
          if (path) return resolved(path);
        }
      }
    }
    // Playwright registers ".ts" with require(), so package subpaths resolve without it.
    try { return next(name, context); }
    catch (error) {
      for (let dir = dirname(from); dir !== dirname(dir); dir = dirname(dir)) {
        const path = fileCandidate(join(dir, 'node_modules', name));
        if (path) return resolved(path);
      }
      throw error;
    }
  }
  return Object.assign(resolveModule, { validate });
}
