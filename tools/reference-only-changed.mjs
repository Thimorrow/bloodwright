// --only-changed for the trusted inline fixtures. Git only ever sees the
// disposable fixture repository: discovery stops before the enclosing checkout.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export function changedFiles(fixture, cwd, ref) {
  const root = realpathSync(fixture);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  Object.assign(env, { GIT_CEILING_DIRECTORIES:dirname(root), GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null' });
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd, env, encoding:'utf8', timeout:10000, shell:false });
    if (result.status !== 0)
      throw Error('\nCannot detect changed files for --only-changed mode:\ngit ' + (args[0] === 'diff' ? 'diff ' + base + ' --name-only' : args.join(' ')) + '\n\n' +
        (result.error?.message ?? result.stderr));
    return result.stdout;
  };
  const top = realpathSync(git(['rev-parse', '--show-toplevel']).replace(/\n$/, ''));
  if (top !== root && !top.startsWith(root + sep)) throw Error('--only-changed repository is outside the fixture');
  const base = typeof ref === 'string' && ref !== 'true' ? ref : 'HEAD';
  const untracked = git(['ls-files', '-z', '--others', '--exclude-standard', '--full-name', '--', ':/']);
  const tracked = git(['diff', '-z', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv', '--end-of-options', base]);
  return new Set((untracked + tracked).split('\0').filter(Boolean).map(path => resolve(top, path)));
}

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

// Static relative imports only; tsconfig path aliases are not followed.
export function affected(file, changed, root, seen = new Set()) {
  if (changed.has(file)) return true;
  if (seen.has(file)) return false;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  const imports = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}(?:\/[^'"\n]*)?)\1/g;
  for (const [, , specifier] of source.matchAll(imports)) {
    const target = resolve(dirname(file), specifier);
    const stem = target.replace(/\.[cm]?jsx?$/, '');
    const candidates = [target, ...extensions.flatMap(ext => [target + ext, stem + ext, resolve(target, 'index' + ext)])];
    // A deleted module still affects its importers.
    if (candidates.some(path => changed.has(path))) return true;
    const found = candidates.find(path => statSync(path, {throwIfNoEntry:false})?.isFile());
    if (found && realpathSync(found).startsWith(root + sep) && affected(found, changed, root, seen)) return true;
  }
  return false;
}

// This helper creates commits only in a fresh disposable fixture repository.
export function gitFixture(dir) {
  const cwd = realpathSync(dir);
  const env = { PATH:process.env.PATH, HOME:cwd, GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null',
    GIT_CEILING_DIRECTORIES:dirname(cwd), GIT_AUTHOR_NAME:'Fixture', GIT_COMMITTER_NAME:'Fixture',
    GIT_AUTHOR_EMAIL:'fixture@example.invalid', GIT_COMMITTER_EMAIL:'fixture@example.invalid' };
  const git = args => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      {cwd, env, timeout:10000, encoding:'utf8'});
    if (result.status !== 0) throw result.error ?? Error(result.stderr);
  };
  if (statSync(resolve(cwd, '.git'), {throwIfNoEntry:false})) throw Error('Expected fresh fixture');
  git(['init','--initial-branch=main']);
  return command => {
    if (command === 'add .') return git(['add','.']);
    const match = /^commit( -a)? -m (?:"([^"]+)"|([^ ]+))$/.exec(command);
    if (!match) throw Error('Unsupported fixture git command');
    return git(['commit', ...(match[1] ? ['-a'] : []), '-m', match[2] ?? match[3]]);
  };
}
