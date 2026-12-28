"""Read-only preflight for specs taken from the pinned Playwright checkout."""
import os
from pathlib import Path, PurePosixPath
import re
import subprocess


def _git(root, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_LITERAL_PATHSPECS='1', GIT_NO_REPLACE_OBJECTS='1', GIT_OPTIONAL_LOCKS='0')
    try:
        return subprocess.run(['git', '-c', 'core.fsmonitor=false', '-C', str(root), *args], env=env,
                              check=True, capture_output=True, encoding='utf-8', errors='surrogateescape').stdout
    except subprocess.CalledProcessError as error:
        raise ValueError(f'git {args[0]} failed in {root}: {error.stderr.strip()}') from error
    except OSError as error:
        raise ValueError(f'cannot run git in {root}: {error}') from error


def verify_reference(root: Path, revision: str, paths: list[str]) -> None:
    """Require HEAD at revision and unmodified regular files; paths are relative to root/tests."""
    if not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', revision):
        raise ValueError(f'reference revision is not a full SHA: {revision!r}')
    # The spec host matches MCP fixture imports against the literal spec URL.
    if root.is_symlink() or root.parent.is_symlink():
        raise ValueError('Use a real reference checkout, not a symlink, for fixture resolution')
    if not paths:
        raise ValueError('no reference specs selected')
    for path in paths:
        pure = PurePosixPath(path)
        if (not path or pure.is_absolute() or '..' in pure.parts or str(pure) != path
                or path == '.' or '\\' in path or '\0' in path):
            raise ValueError(f'unsafe reference path: {path!r}')
    names = sorted({f'tests/{path}' for path in paths})

    # A missing nested checkout must not resolve to the enclosing repository.
    top = _git(root, 'rev-parse', '--show-toplevel').removesuffix('\n')
    if Path(top).resolve() != Path(root).resolve():
        raise ValueError(f'{root} is not a git checkout root')
    head = _git(root, 'rev-parse', '--verify', 'HEAD^{commit}').strip()
    if head != revision:
        raise ValueError(f'reference HEAD is {head}, expected {revision}')

    regular = set()
    for entry in _git(root, 'ls-tree', '-z', revision, '--', *names).split('\0')[:-1]:
        meta, name = entry.split('\t', 1)
        if meta.split()[0] in ('100644', '100755'):
            regular.add(name)
    if missing := [name for name in names if name not in regular]:
        raise ValueError(f'not tracked regular files: {missing}')

    # assume-unchanged and skip-worktree entries would hide edits from status.
    entries = _git(root, 'ls-files', '-v', '-z', '--', *names).split('\0')[:-1]
    if hidden := [entry[2:] for entry in entries if entry[0] in 'Ss' or entry[0].islower()]:
        raise ValueError(f'reference changes may be hidden by index flags: {hidden}')
    changed = _git(root, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=no', '--', *names)
    if changed:
        raise ValueError(f'reference specs changed: {changed.split(chr(0))[:-1]}')
