// Which tests of a project run: filters first, then .only across everything that is left.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileHash } from './test-artifacts.js';

const posix = path => path.split(sep).join('/');

// /pattern/flags or a plain pattern without regard to case.
export function toRegExp(pattern) {
  const [, source, flags] = /^\/(.*)\/([gi]*)$/.exec(pattern) ?? [];
  return source === undefined ? new RegExp(pattern, 'gi') : new RegExp(source, flags);
}

export function parseLocation(arg) {
  const [, file, line, column] = /^(.*?):(\d+):?(\d+)?$/.exec(arg) ?? [];
  return file === undefined ? {file:arg, line:0, column:0} : {file, line:Number(line), column:Number(column ?? 0)};
}

// One test, group or file per line: [project] > file > group > test
export function testList(path) {
  try {
    return readFileSync(path, 'utf8').split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')).map(line => {
      const parts = line.split(line.includes('›') ? '›' : '>').map(part => part.trim());
      let project;
      if (parts[0].startsWith('[')) {
        if (!parts[0].endsWith(']')) throw Error('Malformed test description: ' + line);
        project = parts.shift().slice(1, -1);
      }
      const [file, ...titles] = parts;
      return {project, file:posix(parseLocation(file).file), titles};
    });
  } catch (error) { throw Error(path + ': Cannot read test list file: ' + error.message); }
}

export const listedFile = (list, rootDir, path) => list.some(item => item.file === posix(relative(rootDir, path)));

// Uncommitted files, or everything that differs from a commit.
export function changedFiles(commit, dir) {
  const git = args => execFileSync('git', args, {encoding:'utf8', stdio:'pipe', cwd:dir});
  function list(args, separator) {
    try { return git(args).split(separator).filter(Boolean); }
    catch (error) {
      const output = error.output ?? [error.message];
      if (output.some(line => line?.includes('unknown revision')) && git(['rev-parse','--is-shallow-repository']).trim() === 'true')
        throw Error("The repository is a shallow clone and does not have '" + commit + "' available locally.\n" +
          'Note that GitHub Actions checkout is shallow by default: https://github.com/actions/checkout');
      throw Error(['Cannot detect changed files for --only-changed mode:', 'git ' + args.join(' '), '', ...output].join('\n'));
    }
  }
  const untracked = list(['ls-files','--others','--exclude-standard','-z'], '\0').map(file => join(dir, file));
  const [root] = list(['rev-parse','--show-toplevel'], '\n');
  return [...untracked, ...list(['diff',commit,'--name-only','-z'], '\0').map(file => join(root, file))];
}

// Remember which file imports which. --only-changed also runs the tests above a changed helper.
const imports = new Map();
export function trackImports() {
  const local = url => url?.startsWith('file:') && !url.includes('/node_modules/') ? fileURLToPath(url.split('?')[0]) : undefined;
  registerHooks({resolve(name, context, next) {
    const result = next(name, context), from = local(context.parentURL), to = local(result.url);
    if (from && to) (imports.get(from) ?? imports.set(from, new Set()).get(from)).add(to);
    return result;
  }});
}

function touches(path, changed, seen = new Set()) {
  if (changed.has(path)) return true;
  if (seen.has(path)) return false;
  seen.add(path);
  return [...imports.get(path) ?? []].some(file => touches(file, changed, seen));
}

function matcher(project, path) {
  if (project.changed && !touches(path, new Set(project.changed))) return () => false;
  const matchers = Object.fromEntries(Object.entries(project.filters).map(([key, patterns]) =>
    [key, patterns.map(([source, flags]) => new RegExp(source, flags))]));
  const positions = project.locations?.[path];
  const matches = (patterns, text) => patterns.some(re => { re.lastIndex = 0; return re.test(text); });
  const {include, exclude} = project.lists ?? {};
  const file = posix(relative(project.rootDir, path));
  return entry => {
    if (positions && !positions.some(({line, column}) => [...entry.scopes, entry].some(item =>
      item.location?.line === line && (!column || item.location.column === column)))) return false;
    const titles = [...entry.scopes.map(s => s.title), entry.title].filter(Boolean);
    const listed = list => list.some(item => (item.project === undefined || item.project === project.name) && item.file === file &&
      item.titles.length <= titles.length && item.titles.every((title, i) => title === titles[i]));
    if (include && !listed(include) || exclude && listed(exclude)) return false;
    const text = [project.name, relative(project.testDir, path), ...titles,
      ...entry.scopes.flatMap(s => s.tags), ...entry.tags].filter(Boolean).join(' ');
    return (!matchers.include.length || matches(matchers.include, text)) && !matches(matchers.exclude, text) &&
      (!matchers.cli.length || matches(matchers.cli, text)) && !matches(matchers.invert, text);
  };
}

// Tests which have to stay together in one worker keep their order. The first scope is the file.
function shuffled(project, path, entries) {
  const groups = new Map();
  for (const item of entries) {
    const {scopes} = item[1];
    const parallel = project.fullyParallel || scopes.some(scope => scope.mode === 'parallel');
    const key = parallel ? scopes.find(scope => scope.mode === 'serial' || scope.mode === 'default') ?? item : scopes[0];
    if (groups.has(key)) groups.get(key).push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()].map(items => [fileHash(project.shuffle + '\x1e' + path + '\x1e' + items[0][0]), items])
    .sort(([a], [b]) => a < b ? -1 : 1).flatMap(([, items]) => items);
}

// Every module is a path with its registered tests by full title.
export function selectTests(project, modules) {
  const left = modules.map(({path, entries}) => {
    const matches = matcher(project, path);
    return {path, entries:[...entries].filter(([, entry]) => matches(entry))};
  });
  // An inner .only narrows the suite around it. Setup projects always run in full.
  const nodes = entry => [...entry.scopes, entry];
  const holders = new Set();
  let focused = Boolean(project.focused);
  if (!project.dependency && !project.listAll) for (const {entries} of left) for (const [, entry] of entries) {
    const path = nodes(entry), last = path.findLastIndex(node => node.only);
    if (last >= 0) focused = true;
    for (const node of path.slice(0, Math.max(0, last))) holders.add(node);
  }
  const kept = entry => !focused || nodes(entry).every((node, i, path) =>
    i && !holders.has(path[i - 1]) || node.only || holders.has(node));
  return left.map(({path, entries}) => {
    const selected = entries.filter(([, entry]) => kept(entry));
    return {path, matched:new Set(entries.map(([title]) => title)),
      titles:(project.shuffle ? shuffled(project, path, selected) : selected).map(([title]) => title)};
  });
}
