"""Run complete, unmodified upstream specs against the native Blood runner."""
import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess

ROOT = Path('.reference/playwright/tests')
BASELINE = {'locator-list': 1, 'locator-evaluate': 5, 'locator-click': 5}
# Complete files at the pinned revision. Counts include platform skips.
EXTENDED = {
    **BASELINE,
    'eval-on-selector': 26, 'eval-on-selector-all': 9,
    'jshandle-as-element': 4, 'jshandle-evaluate': 2, 'jshandle-json-value': 3,
    'jshandle-properties': 8, 'jshandle-to-string': 6,
    'locator-convenience': 22, 'locator-element-handle': 5, 'locator-is-visible': 11,
    'locator-query': 26, 'locator-wait-for-function': 11,
    'page-add-init-script': 11, 'page-add-script-tag': 12, 'page-add-style-tag': 8,
    'page-dialog': 13, 'page-dispatchevent': 17, 'page-emulate-media': 12,
    'page-evaluate': 101, 'page-evaluate-handle': 11,
    'page-event-console': 20, 'page-event-pageerror': 14,
    'page-fill': 41, 'page-keyboard': 53, 'page-mouse': 16, 'page-select-option': 34,
    'page-wait-for-function': 26, 'selectors-css': 27, 'selectors-get-by': 27,
    'selectors-misc': 21, 'selectors-role': 16, 'selectors-text': 22,
    'elementhandle-wait-for-element-state': 12, 'elementhandle-convenience': 15,
    'elementhandle-scroll-into-view': 10, 'elementhandle-select-text': 5,
    'elementhandle-query-selector': 7, 'elementhandle-type': 5, 'elementhandle-press': 5,
    'elementhandle-eval-on-selector': 6, 'page-filechooser': 28, 'page-set-input-files': 22,
    'page-wait-for-request': 8, 'page-wait-for-response': 8, 'page-event-network': 8,
    'network-post-data': 6, 'page-set-extra-http-headers': 5, 'page-network-response': 29,
    'page-network-sizes': 15, 'page-network-request': 30, 'page-request-fallback': 14,
    'expect-to-have-accessible': 15, 'expect-to-have-text': 29, 'expect-to-have-value': 11,
    'expect-builtins': 278, 'expect-boolean': 86, 'page-aria-snapshot-json': 11,
    'page-aria-snapshot': 47, 'page-aria-snapshot-ai': 47, 'page-drag': 22, 'page-strict': 10,
    'queryselector': 17, 'selectors-register': 6, 'selectors-frame': 35,
    'library/browsercontext-set-extra-http-headers': 2,
    'library/browsercontext-clearcookies': 10, 'library/browsercontext-cookies': 19,
    'library/browsercontext-add-cookies': 23,
    'page-evaluate-callback': 23, 'page-add-init-script-callback': 12, 'page-expose-function': 22,
    'page-request-gc': 2, 'page-listeners': 3, 'page-basic': 20, 'frame-frame-element': 6,
    'elementhandle-content-frame': 5, 'elementhandle-owner-frame': 7, 'frame-goto': 4,
    'page-history': 16, 'page-wait-for-url': 11, 'page-wait-for-load-state': 18, 'page-event-load': 2,
    'page-check': 17, 'page-focus': 13, 'wheel': 7, 'retarget': 15, 'page-click-scroll': 12,
    'expect-misc': 63, 'expect-matcher-result': 5, 'expect-timeout': 15,
    'to-match-aria-snapshot': 36, 'matchers.misc': 2, 'page-localstorage': 9,
    'library/web-socket': 15, 'library/browsercontext-route': 21, 'library/download': 38,
    'library/browsercontext-storage-state': 24, 'library/geolocation': 9,
    'library/browsercontext-add-init-script': 12, 'library/browsercontext-expose-function': 7,
    'page-navigation': 4, 'page-wait-for-navigation': 15, 'frame-hierarchy': 13,
    'library/browsercontext-events': 19, 'library/tap': 9, 'library/locator-dispatchevent-touch': 1,
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('specs', nargs='*', help='Spec name under tests/page, or a path relative to tests/')
    parser.add_argument('--extended', action='store_true', help=f'Run the {len(EXTENDED)}-file compatibility suite')
    parser.add_argument('--browser', choices=['chromium', 'firefox', 'webkit', 'all'], default='all')
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--timeout', type=int, default=15000)
    parser.add_argument('--filter')
    parser.add_argument('--isolated', action='store_true', help='Start a new process for each case')
    parser.add_argument('--report', default='conformance', help='Report name under .reference/')
    args = parser.parse_args()
    if not args.report.replace('-', '').replace('_', '').isalnum():
        parser.error('Invalid report name')
    if args.extended and args.specs:
        parser.error('Choose either --extended or individual specs')
    specs = []
    for name in (args.specs or (EXTENDED if args.extended else BASELINE)):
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
                key = path.relative_to(ROOT).as_posix().removeprefix('page/').removesuffix('.spec.ts')
                target = EXTENDED.get(key)
                if not count or (target is not None and count != target):
                    raise SystemExit(f'Unexpected case count for {path} on {browser}: {count}')
        if not args.specs and not args.extended and counts != {'passed': 11 * len(matrix)}:
            raise SystemExit('Upstream locator checks failed or the number of cases changed')
    if run.returncode or report['stats']['unexpected'] or report['stats']['flaky']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
