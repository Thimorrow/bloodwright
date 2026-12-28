"""Run complete, unmodified upstream specs against the native Blood runner."""
import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path('.reference/playwright/tests')
BASELINE = {'locator-list': 1, 'locator-evaluate': 5, 'locator-click': 5}
# Complete files at the pinned revision. Counts include platform skips.
EXTENDED = {
    'library/hit-target': 22,
    'elementhandle-screenshot': 19,
    'page-screenshot': 71,
    'expect-with-snapshot': 14,
    'frame-evaluate': 13,
    'locator-any-frame': 51,
    'locator-frame': 25,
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
    'page-add-locator-handler': 14, 'page-cache-storage': 1,
    'library/page-clock': 55, 'library/route-web-socket': 42,
    'library/browsercontext-strict': 4, 'library/browsercontext-timezone-id': 6,
    'library/browsercontext-locale': 14,
    'workers': 26, 'elementhandle-bounding-box': 9, 'locator-misc-1': 13, 'locator-misc-2': 17,
    'page-wait-for-selector-2': 33, 'page-request-continue': 39, 'page-route': 60,
    'page-network-idle': 14, 'library/unroute-behavior': 16, 'interception': 14,
    'page-click-timeout-1': 3, 'page-click-timeout-2': 2, 'page-click-timeout-3': 4,
    'page-click-timeout-4': 3, 'page-autowaiting-basic': 12, 'page-autowaiting-no-hang': 11,
    'page-click-during-navigation': 1, 'page-click-react': 3, 'page-click': 93,
    'library/browsercontext-pages': 12, 'library/browsercontext-page-event': 11, 'library/page-close': 18,
    'library/browsercontext-viewport': 17, 'library/browsercontext-viewport-mobile': 16,
    'library/browsercontext-device': 8, 'library/browsercontext-user-agent': 7, 'library/browsercontext-dsf': 2,
    'library/browsercontext-credentials': 16, 'library/popup': 16,
    'library/browsercontext-fetch-algorithms': 15, 'library/global-fetch-cookie': 35,
    'library/browsercontext-fetch-happy-eyeballs': 4, 'library/global-fetch': 77,
    'page-event-request': 17, 'page-request-fulfill': 24, 'library/page-event-crash': 8,
    'library/inspector/cli-codegen-javascript': 7,
    'library/shared-worker': 1,
    'library/emulation-coop': 3,
    'library/pdf': 2,
    'library/browser': 7,
    'library/favicon': 1,
    'library/browsercontext-fetch': 128,
    'library/browsercontext-service-worker-policy': 8,
    'library/inspector/recorder-api': 16, 'library/inspector/console-api': 10,
    'library/inspector/cli-codegen-aria': 7, 'library/inspector/title': 3,
    'library/inspector/cli-codegen-pick-locator': 2,
    'library/resource-timing': 5, 'library/browsercontext-network-event': 8, 'library/ignorehttpserrors': 7,
    'page-leaks': 4, 'page-request-intercept': 15, 'page-event-popup': 14, 'page-set-content': 18, 'library/locator-highlight': 7, 'page-drop': 7, 'locator-highlight': 1, 'elementhandle-click': 9, 'elementhandle-misc': 10,
    'page-wait-for-selector-1': 17, 'page-evaluate-no-stall': 3, 'page-transition': 1,
    'firefox-network-response': 5, 'page-goto': 73,
    'library/emulation-focus': 13,
}

# Event and inline runner tests run once. Some inner projects use Chromium.
RUNNER_SPECS = {
    'playwright-test/reporter-json': 16,
    'playwright-test/reporter-onend': 3,
    'playwright-test/test-output-dir': 16,
    'playwright-test/basic': 28,
    'playwright-test/stdio': 6,
    'library/events/add-listeners': 4,
    'library/events/check-listener-leaks': 3,
    'library/events/events-list': 1,
    'library/events/listener-count': 1,
    'library/events/listener-errors': 4,
    'library/events/listeners': 9,
    'library/events/listeners-side-effects': 1,
    'library/events/max-listeners': 1,
    'library/events/method-names': 1,
    'library/events/modify-in-emit': 2,
    'library/events/num-args': 1,
    'library/events/once': 2,
    'library/events/prepend': 2,
    'library/events/remove-all-listeners': 6,
    'library/events/remove-all-listeners-wait': 4,
    'library/events/remove-listeners': 10,
    'library/events/set-max-listeners-side-effects': 1,
    'library/events/special-event-names': 1,
    'library/events/subclass': 2,
    'library/events/symbols': 1,
    'playwright-test/fixtures': 33,
    'playwright-test/fixture-errors': 36,
    'playwright-test/hooks': 34,
    'playwright-test/timeout': 24,
    'playwright-test/test-locks': 12,
    'playwright-test/reporter-attachment': 16,
    'playwright-test/command-line-filter': 10,
    'playwright-test/decorators': 1,
    'playwright-test/expect-soft': 4,
    'playwright-test/expect-configure': 10,
    'playwright-test/expect-poll': 16,
    'playwright-test/expect-to-pass': 16,
    'playwright-test/list-mode': 8,
    'playwright-test/match-grep': 8,
    'playwright-test/override-timeout': 3,
    'playwright-test/repeat-each': 2,
    'playwright-test/test-grep': 5,
    'playwright-test/test-info': 4,
    'playwright-test/test-list': 11,
    'playwright-test/test-tag': 8,
    'playwright-test/max-failures': 8, 'playwright-test/deps': 27,
    'playwright-test/test-parallel': 9, 'playwright-test/worker-index': 13,
    'playwright-test/test-serial': 12, 'playwright-test/shuffle': 4, 'playwright-test/retry': 20,
    'playwright-test/gitignore': 8, 'playwright-test/test-ignore': 18, 'playwright-test/shard': 19,
    'playwright-test/test-use': 6,
    'playwright-test/test-extend': 7, 'playwright-test/test-modifiers': 26,
    # These also start Firefox, WebKit and headed Chromium.
    'playwright-test/playwright': 41, 'playwright-test/playwright.reuse': 13, 'playwright-test/playwright.trace': 58,
}

# Genuine stdio sessions with the extended MCP toolset.
MCP_SPECS = {
    'mcp/autowait': 1,
    'mcp/click': 6,
    'mcp/emulation': 2,
    'mcp/find': 13,
    'mcp/mouse': 5,
    'mcp/network-offline': 4,
    'mcp/validation': 2,
    'mcp/verify': 18,
    'mcp/wait': 7,
}

CLI_SPECS = {
    'mcp/cli-persistent': 1,
    'mcp/cli-isolated': 3,
    'mcp/cli-cookies': 5,
    'mcp/cli-drag': 2,
    'mcp/cli-emulation': 1,
    'mcp/cli-find': 8,
    'mcp/cli-help': 6,
    'mcp/cli-json': 25,
    'mcp/cli-keyboard': 2,
    'mcp/cli-mouse': 3,
    'mcp/cli-navigation': 11,
    'mcp/cli-network-offline': 1,
    'mcp/cli-parsing': 10,
    'mcp/cli-route': 14,
    'mcp/cli-run-code': 6,
    'mcp/cli-save-as': 10,
    'mcp/cli-storage': 4,
    'mcp/cli-webstorage': 10,
}

CHROMIUM_SPECS = {
    # NA-091 requires launchPersistentContext.
    'library/browsercontext-base-url': 8,
    'library/client-certificates': 42,
    'library/chromium/css-coverage': 10,
    'library/chromium/js-coverage': 7,
    'library/chromium/session': 16,
    'library/chromium/tracing': 7,
}


# Each named suite owns complete files, and checks their case counts.
SUITES = {
    'extended': (EXTENDED, 'all', 15000),
    'runner-suite': (RUNNER_SPECS, 'chromium', 46000),
    'mcp-suite': (MCP_SPECS, 'chromium', 46000),
    'cli-suite': (CLI_SPECS, 'chromium', 45000),
    'chromium-suite': (CHROMIUM_SPECS, 'chromium', 15000),
}


def all_suites(prefix, workers):
    """Run all maintained groups. Only publish the summary after validation."""
    root = Path('.reference')
    output = root / (prefix + '.json')
    if output.exists():
        raise SystemExit(f'{output} already exists. Choose a new --report name.')
    discovery = root / (prefix + '-discovery.json')
    if not Path('tools/reference-deps/node_modules/.package-lock.json').is_file():
        raise SystemExit('Run ./pw install --reference before --all-suites')
    with (root / 'inventory.json').open() as source, discovery.open('w') as stream:
        subprocess.run([sys.executable, 'tools/suite_discovery.py', '--jobs', str(min(4, workers))],
                       stdin=source, stdout=stream, check=True)

    def run_group(name):
        # Inline projects manage their own workers. Keep only one such project
        # active and give the rest of the available slots to the browser matrix.
        slots = max(1, workers - 1) if name == 'extended' else 1
        command = [sys.executable, __file__, '--' + name, '--workers', str(slots), '--report', prefix + '-' + name]
        return subprocess.run(command).returncode

    with ThreadPoolExecutor(max_workers=min(2, workers)) as pool:
        failed = [name for name, result in zip(SUITES, pool.map(run_group, SUITES)) if result]
    if failed:
        raise SystemExit('Failed suites: ' + ', '.join(failed))
    command = [sys.executable, 'tools/suite_evidence.py', str(discovery)]
    for name in SUITES:
        command.extend(['--' + name, str(root / (prefix + '-' + name + '.json'))])
    summary = subprocess.check_output(command)
    with output.open('xb') as stream:
        stream.write(summary)
    print(output, json.loads(summary)['counts'])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('specs', nargs='*', help='Spec name under tests/page, or a path relative to tests/')
    groups = parser.add_mutually_exclusive_group()
    groups.add_argument('--all-suites', action='store_true',
                        help='Discover the whole reference tree and run every maintained suite, then validate the reports')
    for suite, (files, browser, _) in SUITES.items():
        scope = 'one project, Chromium fixtures' if suite == 'runner-suite' else 'default browser ' + browser
        groups.add_argument('--' + suite, dest='suite', action='store_const', const=suite,
                            help=f'Run {len(files)} complete files ({scope})')
    parser.add_argument('--channel', choices=['msedge'], help='Run explicit Chromium specs against installed Microsoft Edge')
    parser.add_argument('--headed', action='store_true', help='Run reference browser fixtures in a visible window')
    parser.add_argument('--browser', choices=['chromium', 'firefox', 'webkit', 'blood', 'all'])
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--timeout', type=int)
    parser.add_argument('--filter')
    parser.add_argument('--isolated', action='store_true', help='Start a new process for each case')
    parser.add_argument('--report', default='conformance', help='Report name under .reference/')
    args = parser.parse_args()
    if not args.report.replace('-', '').replace('_', '').isalnum():
        parser.error('Invalid report name')
    if args.workers < 1:
        parser.error('Expected at least one worker')
    if args.channel and (not args.specs or args.browser != 'chromium' or args.suite or args.all_suites):
        parser.error('--channel requires --browser chromium and explicit specs')
    if args.all_suites:
        if args.specs or args.filter is not None or args.browser or args.timeout is not None or args.isolated or args.headed:
            parser.error('--all-suites accepts only --workers and --report')
        return all_suites(args.report, args.workers)
    if args.headed and args.suite == 'runner-suite':
        parser.error('--headed requires a browser suite')
    if args.suite and args.specs:
        parser.error('Choose a named suite or individual specs')
    if args.suite == 'runner-suite' and args.browser is not None:
        parser.error('--runner-suite runs once with Chromium available')
    if args.suite == 'chromium-suite' and args.browser not in (None, 'chromium'):
        parser.error('--chromium-suite requires Chromium')
    group, default_browser, default_timeout = SUITES.get(args.suite, (None, 'all', 15000))
    args.browser = args.browser or default_browser
    if args.timeout is None:
        args.timeout = default_timeout
    specs = []
    for name in (args.specs or group or BASELINE):
        rel = Path(name if name.endswith(('.spec.ts', '.spec.js')) else name + '.spec.ts')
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
               '--timeout', str(args.timeout), '--forbid-only',
               '--last-failed-file', str(output.with_suffix('.last-run.json'))]
    if not args.isolated:
        command.append('--reuse-browser')
    if args.filter:
        command += ['--filter', args.filter]
    command.extend(specs)
    env = dict(os.environ, BLOOD_UPSTREAM_URL='http://127.0.0.1', BLOOD_UPSTREAM_REFERENCE='1',
               BLOOD_UPSTREAM_HEADED='1' if args.headed else '0')
    env.pop('BLOOD_UPSTREAM_CHANNEL', None)
    if args.browser == 'blood':
        # Specs that start Chromium another way must fail here, not pass as Blood Browser.
        env.update(CHROMIUM='/not-used-with-blood/headless-shell', BLOOD_CHROMIUM_FULL='/not-used-with-blood/chromium',
                   CHROMIUM_HEADED='/not-used-with-blood/chromium')
    if args.channel:
        script = "import {channelExecutable} from './client/channels.js'; console.log(channelExecutable('chromium', process.argv[1]))"
        executable = subprocess.check_output(['node', '--input-type=module', '-e', script, args.channel], text=True).strip()
        if not Path(executable).is_file() or not os.access(executable, os.X_OK):
            parser.error('No executable for ' + args.channel)
        env.update(CHROMIUM=executable, CHROMIUM_HEADED=executable, BLOOD_CHROMIUM_FULL=executable,
                   BLOOD_UPSTREAM_CHANNEL=args.channel)
    elif args.headed and args.browser in ('chromium', 'all'):
        full = env.get('CHROMIUM_HEADED') or env.get('BLOOD_CHROMIUM_FULL')
        if full:
            env['CHROMIUM'] = full
        elif 'headless' in env.get('CHROMIUM', ''):
            parser.error('Headed Chromium needs the full build from ./pw install --headed')
    versions = json.loads(Path('bench/node_modules/playwright-core/browsers.json').read_text())
    pinned = {b['name']: b['browserVersion'] for b in versions['browsers'] if 'browserVersion' in b}
    if args.channel:
        pinned.pop('chromium', None)  # The installed channel has its own version.
    env['BLOOD_UPSTREAM_VERSIONS'] = json.dumps(pinned)
    with output.open('w') as stream, log.open('w') as err:
        run = subprocess.run(command, env=env, stdout=stream, stderr=err)
    if not output.stat().st_size:
        raise SystemExit(log.read_text()[-2000:] or 'No JSON from runner')
    report = json.loads(output.read_text())
    if args.channel:
        report['channel'] = args.channel
        output.write_text(json.dumps(report))
    if not report['specs']:
        raise SystemExit('No matching upstream cases ran. Check the names and --filter value.')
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
                target = (group or EXTENDED).get(key)
                if not count or (target is not None and count != target):
                    raise SystemExit(f'Unexpected case count for {path} on {browser}: {count}')
        if not args.specs and not group and counts != {'passed': 11 * len(matrix)}:
            raise SystemExit('Upstream locator checks failed or the number of cases changed')
    if run.returncode or report['stats']['unexpected'] or report['stats']['flaky']:
        raise SystemExit(1)


if __name__ == '__main__':
    main()
