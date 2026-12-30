import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, matchesGlob, relative, resolve, sep } from 'node:path';

function filePatterns(patterns, fallback, root) {
  if (patterns === undefined) return fallback;
  const checks = [patterns].flat().map(pattern => {
    if (typeof pattern !== 'string') {
      const re = new RegExp(pattern.source, pattern.flags);
      return path => { re.lastIndex = 0; return re.test(path); };
    }
    const glob = pattern.startsWith('/') || pattern.startsWith('**/') ? pattern : '**/' + pattern;
    return path => matchesGlob(pattern.startsWith('/') ? path : relative(root, path), glob);
  });
  return path => checks.some(check => check(path));
}

// Like the reference collector, remember the base of each ignore file.
// A later negation can re-include a file beneath an excluded directory.
function ignoreRules(parent, entries) {
  if (!entries.some(entry => entry.name === '.gitignore' && entry.isFile())) return [];
  return readFileSync(join(parent, '.gitignore'), 'utf8').split('\n')
    .map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(rule => {
      const negate = rule.startsWith('!');
      const pattern = negate ? rule.slice(1) : rule;
      const body = pattern.replace(/\/$/, '');
      const glob = body.includes('/') ? body.replace(/^\//, '') : '**/' + body;
      // Files in one folder share their parent paths. Match each path once per rule.
      return {parent, negate, glob, directory: pattern.endsWith('/'), folders:new Map()};
    });
}

function matchesFolder(folder, {glob, folders}) {
  let match = folders.get(folder);
  if (match === undefined) folders.set(folder, match = matchesGlob(folder, glob));
  return match;
}

function excluded(path, rules) {
  let ignored = false;
  let parent, file, folders;
  for (const rule of rules) {
    if (ignored !== rule.negate || !rule.glob) continue;
    // Rules of one ignore file are adjacent and see the same relative path.
    if (parent !== rule.parent) {
      parent = rule.parent;
      const parts = relative(parent, path).split(sep);
      file = parts.join('/');
      folders = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
    }
    if (folders.some(folder => matchesFolder(folder, rule)) || (!rule.directory && matchesGlob(file, rule.glob)))
      ignored = !rule.negate;
  }
  return ignored;
}

export function projectFiles(project, accept = () => true) {
  const { testDir, testMatch, testIgnore, respectGitIgnore } = project;
  const include = filePatterns(testMatch, path => /\.(test|spec)\.[cm]?[jt]sx?$/.test(path), testDir);
  const ignore = filePatterns(testIgnore, () => false, testDir);
  // Only regular JS/TS modules in the disposable fixture are candidates.
  // Explicit native runner paths can otherwise name arbitrary executables.
  const paths = [];
  function visit(parent, inherited) {
    const entries = readdirSync(parent, { withFileTypes: true });
    const rules = respectGitIgnore ? inherited.concat(ignoreRules(parent, entries)) : [];
    for (const item of entries) {
      if (['.git', 'node_modules', 'test-results'].includes(item.name)) continue;
      const path = join(parent, item.name);
      if (item.isDirectory()) visit(path, rules);
      if (item.isFile() && /\.[cm]?[jt]sx?$/.test(item.name) &&
          include(path) && !ignore(path) && !excluded(path, rules) &&
          accept(relative(testDir, path), path)) paths.push(path);
    }
  }
  if (lstatSync(testDir, {throwIfNoEntry:false})?.isDirectory()) visit(testDir, []);
  return paths.sort();
}

// The folder of the closest package.json.
export function packageRoot(dir) {
  for (let folder = resolve(dir);; folder = dirname(folder)) {
    if (statSync(join(folder, 'package.json'), {throwIfNoEntry:false})?.isFile()) return folder;
    if (dirname(folder) === folder) return;
  }
}
