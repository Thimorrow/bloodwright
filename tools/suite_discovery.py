"""List pinned Microsoft tests without executing test bodies or granting network access."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

# Windows needs SystemRoot even for the restricted Node startup probe.
NODE_ENV = {'SystemRoot': os.environ['SystemRoot']} if os.name == 'nt' else {}
ROOT = Path('.reference/playwright')
REFERENCE = '4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd'


def failure(stderr):
    lines = stderr.replace(str(Path.cwd()), '.').splitlines()
    error = next((s for s in lines if re.match(r'^\w*Error(?: \[\w+\])?:', s)), None)
    if not error:
        return 'Host exited without returning any test titles'
    return re.split(' imported from | Require stack:', error)[0][:360]


def discover(command, path, timeout, titles=False):
    args = [*command, 'client/spec-host.mjs', str(ROOT / 'tests' / path), 'list', '', 'chromium', '0']
    env = {**NODE_ENV, 'BLOOD_UPSTREAM_REFERENCE': '1', 'BLOOD_UPSTREAM_URL': 'http://127.0.0.1'}
    try:
        result = subprocess.run(args, capture_output=True, timeout=timeout, encoding='utf8',
                                errors='replace', stdin=subprocess.DEVNULL, env=env)
    except subprocess.TimeoutExpired:
        return {'status': 'blocked', 'error': 'Discovery timed out'}
    if result.returncode:
        return {'status': 'blocked', 'error': failure(result.stderr)}
    try:
        names = json.loads(result.stdout)
    except json.JSONDecodeError:
        return {'status': 'blocked', 'error': 'Invalid discovery response'}
    if not isinstance(names, list) or not all(isinstance(s, str) and s for s in names):
        return {'status': 'blocked', 'error': 'Invalid test titles'}
    if not names:
        return {'status': 'empty', 'tests': 0}
    return {'status': 'listed', 'tests': len(names), **({'titles': names} if titles else {})}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--jobs', type=int, default=2, choices=range(1, 9))
    parser.add_argument('--timeout', type=int, default=20)
    parser.add_argument('--suite', action='append', help='Limit to one or more suite names')
    parser.add_argument('--titles', action='store_true', help='Include the ordered titles for per-test comparisons')
    opts = parser.parse_args()
    inventory = json.load(sys.stdin)
    suites = inventory['counts']['suites']
    if opts.timeout < 1 or (opts.suite and not set(opts.suite) <= set(suites)):
        parser.error('Check the timeout and suite names')
    paths = sorted(key[5:] for key in inventory['items'] if key.startswith('spec:') and
                   (not opts.suite or key[5:].split('/')[0] in opts.suite))
    revision = subprocess.check_output(['git', '-C', ROOT, 'rev-parse', 'HEAD'], text=True).strip()
    if revision != REFERENCE or not paths:
        raise SystemExit('Missing spec files or unexpected reference revision')
    # Reject modified or additional test modules, including helpers.
    status = subprocess.check_output(['git', '-C', ROOT, 'status', '--porcelain', '--untracked-files=all', '--', 'tests'])
    if status:
        raise SystemExit('Playwright reference tests changed')
    subprocess.run(['git', '-C', ROOT / 'tests', 'ls-files', '--error-unmatch', '--', *paths],
                   stdout=subprocess.DEVNULL, check=True)
    node = shutil.which('node')
    if not node:
        raise SystemExit('Node required')
    command = [node, '--permission', '--disable-warning=MODULE_TYPELESS_PACKAGE_JSON']
    for path in ['package.blood', 'client', 'tools', 'bench/node_modules', str(ROOT)]:
        command.append('--allow-fs-read=' + str(Path(path).resolve()))
    # Fail closed if Node does not support the required permissions.
    check = """if (!process.permission || ['net', 'fs.write', 'child', 'addons', 'worker'].some(
        p => process.permission.has(p))) process.exit(1)"""
    subprocess.run([*command, '-e', check], env=NODE_ENV, check=True)
    command.extend(['--import', './tools/discovery-resolver.mjs'])
    with ThreadPoolExecutor(opts.jobs) as pool:
        results = dict(zip(paths, pool.map(lambda path: discover(command, path, opts.timeout, opts.titles), paths)))
    counts = Counter(item['status'] for item in results.values())
    report = {'reference': revision, 'phase': 'discovery', 'files': len(results), 'counts': counts,
              'executedTests': 0, 'results': results}
    json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
    print()
    print(f"Discovery only, no test execution. {len(paths)} files. {dict(counts)}", file=sys.stderr)
    return int(counts['blocked'] > 0 or counts['empty'] > 0)


if __name__ == '__main__':
    sys.exit(main())
