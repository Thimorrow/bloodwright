// Cache handling for the trusted playwright-test/cache.spec.ts fixtures.
// Every path must stay inside the calling test's output directory.
// Blood does not execute from these entries.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { basename, dirname, extname, resolve, sep } from 'node:path';

const hex = (text, length) => createHash('sha1').update(text).digest('hex').slice(0, length);

function inside(root, name) {
  const path = resolve(root, name);
  if (!path.startsWith(root + sep)) throw Error('Cache path outside fixture: ' + name);
  for (let part = path; part !== root; part = dirname(part)) {
    if (lstatSync(part, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error('Cache symlink: ' + name);
  }
  return path;
}

// Removes the cache variables from env and returns the selected directory.
export function takeCacheDir(env) {
  const {PLAYWRIGHT_TRANSFORM_CACHE_DIR:transform, PWTEST_CACHE_DIR:fallback} = env;
  delete env.PLAYWRIGHT_TRANSFORM_CACHE_DIR;
  delete env.PWTEST_CACHE_DIR;
  return transform || fallback;
}

// Writes one entry per test file, replacing older versions of the same path.
export function updateCache(root, cacheDir, project, names) {
  const dir = inside(root, resolve(inside(root, cacheDir), 'transform'));
  mkdirSync(dir, {recursive:true});
  for (const name of names) {
    if (!/\.(spec|test)\.[cm]?[jt]s$/.test(name)) continue;
    const path = inside(project, name);
    const source = readFileSync(path, 'utf8');
    const pathHash = hex(path, 10);
    const stem = basename(name, extname(name)).replace(/\W/g, '');
    for (const old of readdirSync(dir))
      if (old.startsWith(pathHash + '_')) unlinkSync(inside(dir, old));
    const entry = resolve(dir, pathHash + '_' + hex(source, 7) + '_' + stem);
    // Type stripping keeps every position, so each line maps onto itself.
    const code = /ts$/.test(name) ? stripTypeScriptTypes(source) : source;
    const mappings = source.split('\n').map((_, line) => line ? 'AACA' : 'AAAA').join(';');
    writeFileSync(inside(dir, entry + '.js'), code);
    writeFileSync(inside(dir, entry + '.map'), JSON.stringify({version:3, sources:[path], names:[], mappings}));
  }
}

// `clear-cache` for a generated project. The cache is private to the fixture,
// and the project's config is not loaded.
export function clearCache(root, command, args = []) {
  if (command !== 'clear-cache' || args.length) throw Error('Unsupported inline CLI command: ' + command);
  rmSync(inside(root, 'playwright-test-cli-cache'), {recursive:true, force:true});
  return {exitCode:0, stdout:'', stderr:''};
}
