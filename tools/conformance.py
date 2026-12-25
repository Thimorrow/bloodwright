"""Run complete, unmodified upstream specs against the native Blood runner."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess

ROOT = Path('.reference/playwright/tests')
BASELINE = {'locator-list': 1, 'locator-evaluate': 5, 'locator-click': 5}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('specs', nargs='*', help='Spec name under tests/page, or a path relative to tests/')
    parser.add_argument('--browser', choices=['chromium', 'firefox', 'webkit', 'all'], default='all')
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--timeout', type=int, default=15000)
    parser.add_argument('--filter')
    parser.add_argument('--isolated', action='store_true', help='Start a new process for each case')
    parser.add_argument('--report', default='conformance', help='Report name under .reference/')
    args = parser.parse_args()
    if not args.report.replace('-', '').replace('_', '').isalnum():
        parser.error('Invalid report name')
    specs = []
    for name in (args.specs or BASELINE):
        rel = Path(name if name.endswith('.spec.ts') else name + '.spec.ts')
        path = ROOT / (rel if '/' in name else Path('page') / rel)
        if not path.resolve().is_relative_to(ROOT.resolve()) or not path.is_file():
            parser.error('Unknown upstream file: ' + name)
        specs.append(path)
    if len(set(specs)) != len(specs):
        parser.error('Duplicate spec')
    # Never report edited reference cases as upstream conformance.
    subprocess.run(['git', '-C', ROOT, 'diff', '--exit-code', 'HEAD', '--', *[p.relative_to(ROOT) for p in specs]], check=True)
    subprocess.run(['git', '-C', ROOT, 'ls-files', '--error-unmatch', '--', *[p.relative_to(ROOT) for p in specs]],
                   check=True, stdout=subprocess.DEVNULL)
    output = Path('.reference') / (args.report + '.json')
    log = output.with_suffix('.log')
    command = ['./runner/runner', '--browser', args.browser, '--workers', str(args.workers), '--json',
               '--timeout', str(args.timeout), '--forbid-only']
    if not args.isolated:
        command.append('--reuse-browser')
    if args.filter:
        command += ['--filter', args.filter]
    command.extend(specs)
    env = dict(os.environ, BLOOD_UPSTREAM_URL='http://127.0.0.1', BLOOD_UPSTREAM_REFERENCE='1')
    versions = json.loads(Path('bench/node_modules/playwright-core/browsers.json').read_text())
    env['BLOOD_UPSTREAM_VERSIONS'] = json.dumps({b['name']: b['browserVersion'] for b in versions['browsers'] if 'browserVersion' in b})
    with output.open('w') as stream, log.open('w') as err:
        run = subprocess.run(command, env=env, stdout=stream, stderr=err)
    if not output.stat().st_size:
        raise SystemExit(log.read_text()[-2000:] or 'No JSON from runner')
    report = json.loads(output.read_text())
    counts = Counter()
    seen = Counter()
    for spec in report['specs']:
        attempt = spec['attempts'][-1]
        counts[attempt['status']] += 1
        seen[spec['path'], spec['browser']] += 1
        if spec['outcome'] != 'expected' or attempt['status'] != 'passed':
            print(spec['browser'], spec['title'], attempt['status'], attempt.get('error', '')[:130])
    print(f'{output} {dict(counts)}')
    matrix = ['chromium', 'firefox', 'webkit'] if args.browser == 'all' else [args.browser]
    if not args.filter:
        for path in specs:
            for browser in matrix:
                count = seen[str(path), browser]
                target = BASELINE.get(path.name.removesuffix('.spec.ts'))
                if not count or (target is not None and count != target):
                    raise SystemExit(f'Unexpected case count for {path} on {browser}: {count}')
        if not args.specs and counts != {'passed': 11 * len(matrix)}:
            raise SystemExit('Upstream locator checks failed or the number of cases changed')
    if run.returncode or report['stats']['unexpected'] or report['stats']['flaky']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
