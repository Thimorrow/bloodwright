"""Run unchanged upstream runner specs against the public CLI instead of the inline adapter.

The pinned official Playwright runs the outer tests with their original
fixtures. Those start packages/playwright-test/cli.js as a child process. For
--cli blood only that entry point is replaced by the Bloodwright command line.
"""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import tempfile

from parity_matrix import BENCH, BROWSERS, ROOT, check_pin

REPO = Path(__file__).resolve().parents[1]
DEPS = REPO / 'tools/reference-deps/node_modules'

SHIM = """
const {join} = require('node:path');
const root = %s;
const [command, ...args] = process.argv.slice(2);
const entry = {test:['project-cli.mjs', process.cwd()], 'merge-reports':['merge-reports.mjs']}[command];
if (!entry) { console.error('Unsupported command: ' + command); process.exit(2); }
const env = {...process.env, BLOOD_DRIVER:join(root, 'form-test'), BLOOD_API_DRIVER:join(root, 'api/api'),
  BLOOD_RUNNER:join(root, 'runner/runner'), PW_BROWSER_DIR:%s};
process.execve('/bin/sh', ['sh', '-ec', '. "$1"; shift; exec "$@"', 'bloodwright', join(root, 'tools/engines.sh'),
  process.execPath, join(root, 'client', entry[0]), ...entry.slice(1), ...args], env);
"""

GUARD = """
const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = function(file, args, options) {
  if (Array.isArray(args)) args = args.filter(arg => arg !== '--no-sandbox');
  return spawn.call(this, file, args, options);
};
require('node:module').syncBuiltinESMExports();
"""


def workspace(work, cli, deps):
    modules = work / 'node_modules'
    modules.mkdir()
    for package in ('@playwright', 'playwright', 'playwright-core', 'typescript', '@types'):
        (modules / package).symlink_to(BENCH / package)
    for source in (DEPS, deps):
        for package in source.iterdir():
            if not package.name.startswith('.') and not (modules / package.name).is_symlink():
                (modules / package.name).symlink_to(package.resolve())
    (modules / '.bin').mkdir()
    (modules / '.bin/tsc').symlink_to(BENCH / 'typescript/bin/tsc')
    shutil.copytree(ROOT / 'packages', work / 'packages',
                    ignore=shutil.ignore_patterns('playwright', 'playwright-core', 'playwright-test', 'node_modules', 'dist'))
    for package in ('playwright', 'playwright-core'):
        (work / 'packages' / package).symlink_to(BENCH / package)
    entry = work / 'packages/playwright-test'
    if cli == 'reference':
        entry.symlink_to(BENCH / '@playwright/test')
    else:
        entry.mkdir()
        for file in (BENCH / '@playwright/test').iterdir():
            if file.name != 'cli.js':
                (entry / file.name).symlink_to(file)
        (entry / 'cli.js').write_text(SHIM % (json.dumps(str(REPO)), json.dumps(str(BROWSERS))))
    for folder in ('playwright-test', 'config', 'third_party', 'image_tools', 'assets'):
        shutil.copytree(ROOT / 'tests' / folder, work / 'tests' / folder, symlinks=True)
    (work / 'tests/playwright-test/stable-test-runner/node_modules').symlink_to(modules)
    # Keep Chromium sandboxed in the official child processes too.
    (work / 'sandbox.cjs').write_text(GUARD)
    wrapper = work / 'node'
    wrapper.write_text('#!/bin/sh\nexec ' + shlex.quote(shutil.which('node')) + ' --require '
                       + shlex.quote(str(work / 'sandbox.cjs')) + ' "$@"\n')
    wrapper.chmod(0o700)


def rows(report):
    result = {}

    def visit(suite, titles):
        titles = titles + ([suite['title']] if suite['title'] != suite['file'] else [])
        for spec in suite['specs']:
            for test in spec['tests']:
                last = test['results'][-1] if test['results'] else {'status': 'interrupted'}
                key = suite['file'].removeprefix('playwright-test/') + ' › ' + ' › '.join([*titles, spec['title']])
                if key in result:
                    raise ValueError('Duplicate case ' + key)
                result[key] = {'outcome': test['status'], 'status': last['status'], 'ms': last.get('duration', 0),
                               'error': (last.get('error') or {}).get('message', '')}
        for child in suite.get('suites', []):
            visit(child, titles)
    for suite in report['suites']:
        visit(suite, [])
    return result


def run_tree(command, seconds, **options):
    """Return the exit code. Leave no process behind after a timeout or an interruption."""
    child = subprocess.Popen(command, **options)
    try:
        return child.wait(timeout=seconds)
    except BaseException:
        # Tests start process groups of their own, so follow the parents instead.
        # shortcut: misses processes whose parent has already exited, mark them through the environment if any survive.
        children = {}
        for line in subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid='], text=True).splitlines():
            pid, parent = map(int, line.split())
            children.setdefault(parent, []).append(pid)
        tree = [child.pid]
        for pid in tree:
            tree.extend(children.get(pid, []))
        for pid in tree:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        child.wait()
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('specs', nargs='+', help='Spec names under tests/playwright-test')
    parser.add_argument('--cli', choices=['blood', 'reference'], default='blood')
    parser.add_argument('--deps', type=Path, required=True, help='Offline node_modules with ws 8 and mime 4')
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--seconds', type=int, default=600, help='Wall limit for the whole run')
    parser.add_argument('--grep')
    parser.add_argument('--keep', action='store_true', help='Keep the workspace with all generated projects')
    parser.add_argument('--out', type=Path, required=True, help='New JSON file')
    args = parser.parse_args()
    check_pin()
    names = [name.removesuffix('.spec.ts') + '.spec.ts' for name in args.specs]
    for name in names:
        if not (ROOT / 'tests/playwright-test' / name).is_file():
            parser.error('Unknown spec ' + name)
    if args.out.exists():
        parser.error(f'{args.out} already exists')
    work = Path(tempfile.mkdtemp(prefix='public-runner-')).resolve()
    try:
        workspace(work, args.cli, args.deps.resolve())
        raw = work / 'report.json'
        config = {'testDir': './tests/playwright-test', 'workers': args.workers, 'retries': 0, 'timeout': 30000,
                  'fullyParallel': True, 'snapshotPathTemplate': 'tests/playwright-test/__screenshots__/{testFilePath}/{arg}{ext}',
                  'testIgnore': ['assets/**', 'stable-test-runner/**'], 'outputDir': str(work / 'test-results'),
                  'reporter': [['json', {'outputFile': str(raw)}]], 'projects': [{'name': 'playwright-test'}]}
        (work / 'playwright.config.cjs').write_text('module.exports = ' + json.dumps(config))
        env = dict(PATH=str(work) + os.pathsep + os.environ['PATH'], HOME=str(work), PWTEST_UNDER_TEST='1',
                   FORCE_COLOR='1', PLAYWRIGHT_BROWSERS_PATH=str(BROWSERS), TMPDIR=os.environ.get('TMPDIR', '/tmp'))
        command = [work / 'node', BENCH / '@playwright/test/cli.js', 'test',
                   f'--global-timeout={args.seconds * 1000}', *('/' + name.replace('.', r'\.') + '$' for name in names)]
        if args.grep:
            command.append('--grep=' + args.grep)
        code = run_tree(command, args.seconds + 60, cwd=work, env=env, stdout=subprocess.DEVNULL)
        report = json.loads(raw.read_text())
        cases = rows(report)
        args.out.write_text(json.dumps({'cli': args.cli, 'errors': report['errors'], 'cases': cases}, indent=1) + '\n')
    finally:
        if args.keep:
            print(work)
        else:
            shutil.rmtree(work, ignore_errors=True)
    files = {}
    for key, case in cases.items():
        files.setdefault(key.split(' › ')[0], Counter())[case['outcome']] += 1
    for name, counts in sorted(files.items()):
        print(name, dict(counts))
    total = Counter(case['outcome'] for case in cases.values())
    print(args.out, dict(total), *(error['message'][:300] for error in report['errors']))
    return int(bool(code or report['errors'] or not cases or total['unexpected']))


if __name__ == '__main__':
    raise SystemExit(main())
