"""Offline, paired DOM conformance. Only reviewed whole files may be run."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from suite_discovery import ROOT, REFERENCE
from conformance import RUNNER_SPECS
from parity_report import audit, blood_rows, catalog_keys, compare, playwright_rows, unique

ENGINES = ('chromium', 'firefox', 'webkit')
# No user-supplied paths. Both sides use the same local server when requested.
DOM = (
    'library/locator-generator.spec.ts',
    'library/selector-generator.spec.ts',
    'page/locator-any-frame.spec.ts',
    'page/locator-click.spec.ts',
    'page/locator-convenience.spec.ts',
    'page/locator-element-handle.spec.ts',
    'page/locator-evaluate.spec.ts',
    'page/locator-query.spec.ts',
    'page/locator-list.spec.ts',
    'page/locator-wait-for-function.spec.ts',
)
EVENTS = tuple(sorted(p + '.spec.ts' for p in RUNNER_SPECS if p.startswith('library/events/')))
ACTIONS = ('library/slowmo.spec.ts',)
UNLOAD = ('library/beforeunload.spec.ts',)
ASSERTIONS = tuple(f'page/{name}.spec.ts' for name in (
    'expect-boolean', 'expect-matcher-result', 'expect-to-have-accessible',
    'expect-to-have-text', 'expect-to-have-value', 'matchers.misc'))
HANDLES = tuple(f'page/{name}.spec.ts' for name in (
    'elementhandle-eval-on-selector', 'eval-on-selector-all', 'jshandle-as-element',
    'jshandle-evaluate', 'jshandle-json-value', 'jshandle-properties', 'jshandle-to-string',
    'locator-highlight', 'locator-is-visible', 'page-check', 'page-dialog', 'page-evaluate-handle',
    'page-strict'))
ELEMENTS = tuple(f'page/{name}.spec.ts' for name in (
    'elementhandle-click', 'elementhandle-content-frame', 'elementhandle-convenience',
    'elementhandle-misc', 'elementhandle-owner-frame', 'elementhandle-select-text',
    'eval-on-selector', 'frame-frame-element', 'page-wait-for-selector-1',
    'page-wait-for-selector-2', 'queryselector', 'selectors-frame', 'selectors-register'))
SUITES = {'dom': DOM, 'events': EVENTS, 'actions': ACTIONS, 'assertions': ASSERTIONS, 'unload': UNLOAD, 'handles': HANDLES, 'elements': ELEMENTS}
REPORTERS = {name: 'playwright-test/reporter-' + name + '.spec.ts'
             for name in ('dot', 'junit', 'line', 'base', 'list')}
REPORTERS['failures'] = 'playwright-test/reporter-only-failures.spec.ts'
REPORTERS['custom'] = 'playwright-test/reporter.spec.ts'
INLINE = {**REPORTERS, **{name:'playwright-test/' + name + '.spec.ts' for name in ('fixtures','fixture-errors','golden')}}
FILES = tuple(path for suite in SUITES.values() for path in suite) + tuple(INLINE.values())
BENCH = Path('bench/node_modules').resolve()
BROWSERS = Path('.reference/browsers').resolve()


def check_pin():
    def git(*args):
        return subprocess.check_output(['git', '-C', ROOT, *args])
    if git('rev-parse', 'HEAD').decode().strip() != REFERENCE or git('status', '--porcelain', '--untracked-files=all'):
        raise ValueError('Expected the clean pinned checkout')
    for file in FILES:
        if git('show', 'HEAD:tests/' + file) != (ROOT / 'tests' / file).read_bytes():
            raise ValueError('Changed input: ' + file)
    for package in ('@playwright/test', 'playwright', 'playwright-core'):
        if json.loads((BENCH / package / 'package.json').read_text())['version'] != '1.66.1':
            raise ValueError('Expected cached Playwright 1.66.1')


def shard(paths, part):
    index, count = map(int, part.split('/'))
    if not 1 <= index <= count <= len(paths):
        raise ValueError('Expected 1 <= index <= count <= number of files')
    return sorted(paths)[index - 1::count]


def reference(work, files, browser, workers, output):
    # The fixture module uses Playwright Test itself and the pinned loopback
    # server. No product methods, expectations or test bodies are replaced.
    (work / 'node_modules').symlink_to(BENCH, target_is_directory=True)
    lib = work / 'packages/playwright-core'
    lib.mkdir(parents=True)
    (lib / 'lib').symlink_to(BENCH / 'playwright-core/lib', target_is_directory=True)
    for folder in ('config', 'page', 'library'):
        (work / 'tests' / folder).mkdir(parents=True)
    if any(path in ACTIONS + ASSERTIONS + HANDLES + ELEMENTS for path in files):
        shutil.copyfile(ROOT / 'tests/config/utils.ts', work / 'tests/config/utils.ts')
    if any(path in EVENTS for path in files):
        (work / 'tests/library/events').mkdir()
        shutil.copyfile(ROOT / 'tests/library/events/utils.ts', work / 'tests/library/events/utils.ts')
    for path in files:
        shutil.copyfile(ROOT / 'tests' / path, work / 'tests' / path)
    if 'page/expect-matcher-result.spec.ts' in files:
        snapshots = 'tests/page/expect-matcher-result.spec.ts-snapshots'
        shutil.copytree(ROOT / snapshots, work / snapshots)
    fixture = (work / 'tests/config/browserTest.ts')
    fixture.write_text("""
import { test as base, expect } from '@playwright/test';
export { expect };
export const contextTest = base.extend({
  mode: ['default', {scope:'worker'}],
  isAndroid: [false, {scope:'worker'}],
  isElectron: [false, {scope:'worker'}],
  electronMajorVersion: [0, {scope:'worker'}],
  browserType: [async ({playwright, browserName}, use) => {
    await use(playwright[browserName]);
  }, {scope:'worker'}],
  toImpl: async ({playwright}, use) => {
    await use(playwright._connection.toImpl);
  },
  server: async ({}, use) => {
    const {createServers} = await import(%s);
    const servers = await createServers();
    try { await use(servers.server); } finally { await servers.stop(); }
  },
  contextFactory: async ({browser}, use) => {
    const contexts = [];
    try {
      await use(async options => {
        const context = await browser.newContext(options);
        contexts.push(context);
        return context;
      });
    } finally { for (const context of contexts) await context.close(); }
  },
});
""" % json.dumps(str(Path('tools/reference-server.mjs').resolve())))
    page_test = "export {contextTest as test, expect} from '../config/browserTest';\n"
    if any(path in ELEMENTS for path in files):
        page_test += "export { rafraf } from '../config/utils';\n"
    (work / 'tests/page/pageTest.ts').write_text(page_test)
    # Playwright launches a second Chromium instance for the inspector. Keep
    # its sandbox enabled too, even though it has separate launch options.
    guard = work / 'sandbox.cjs'
    guard.write_text("""
const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = function(file, args, options) {
  if (Array.isArray(args)) args = args.filter(arg => arg !== '--no-sandbox');
  return spawn.call(this, file, args, options);
};
require('node:module').syncBuiltinESMExports();
""")
    config = {'snapshotPathTemplate':'{testDir}/{testFilePath}-snapshots/{arg}-{projectName}{ext}',
              'testDir':'./tests', 'timeout':15000, 'workers':workers, 'retries':0,
              'reporter':[['json', {'outputFile':str(output)}]],
              'projects':[{'name':browser, 'use':{'browserName':browser,
                          'launchOptions':{'chromiumSandbox':True} if browser == 'chromium' else {}}}]}
    (work / 'playwright.config.cjs').write_text('module.exports = ' + json.dumps(config))
    env = dict(PATH=os.environ['PATH'], HOME=str(work), PWTEST_UNDER_TEST='1', PWTEST_CLI_HEADLESS='1',
               PLAYWRIGHT_BROWSERS_PATH=str(BROWSERS), NODE_OPTIONS='--require=' + json.dumps(str(guard)))
    return subprocess.run(['node', BENCH / '@playwright/test/cli.js', 'test'], cwd=work, env=env,
                          timeout=600).returncode


def native(files, browser, workers, output, *, force_color=False):
    # Use the same native command and fixture settings as conformance.py.
    env = dict(PATH=os.environ['PATH'], HOME=str(output.parent), PLAYWRIGHT_BROWSERS_PATH=str(BROWSERS),
               BLOOD_UPSTREAM_REFERENCE='1', BLOOD_UPSTREAM_URL='http://127.0.0.1')
    if force_color:
        env['FORCE_COLOR'] = '1'
    for key in ('CHROMIUM', 'FIREFOX', 'WEBKIT'):
        if os.environ.get(key):
            env[key] = os.environ[key]
    versions = json.loads((BENCH / 'playwright-core/browsers.json').read_text())
    env['BLOOD_UPSTREAM_VERSIONS'] = json.dumps({
        b['name']:b['browserVersion'] for b in versions['browsers'] if 'browserVersion' in b})
    args = ['./runner/runner', '--browser', browser, '--workers', str(workers), '--json',
            '--timeout', '15000', '--forbid-only', '--reuse-browser',
            '--last-failed-file', str(output.with_suffix('.last-run.json'))]
    with output.open('w') as stream, output.with_suffix('.log').open('w') as log:
        return subprocess.run([*args, *(ROOT / 'tests' / path for path in files)],
                              stdout=stream, stderr=log, env=env, timeout=600).returncode


def fingerprint(files, workers):
    def digest(path):
        return hashlib.sha256(path.read_bytes()).hexdigest()
    return {'pin':REFERENCE, 'workers':workers, 'node':subprocess.check_output(['node','-v'], text=True).strip(),
            'platform':list(os.uname()[i] for i in (0, 2, 4)),
            'tools':{str(path):digest(path) for path in (
                Path(__file__), Path('tools/reference-server.mjs'), BENCH / 'playwright-core/browsers.json',
                BENCH / 'playwright-core/lib/coreBundle.js', Path('bench/package-lock.json'))},
            'files':{p:digest(ROOT / 'tests' / p) for p in files}}


def cached_reference(cache, info, engine, expected):
    if not cache or not (cache / 'inputs.json').is_file() or json.loads((cache / 'inputs.json').read_text()) != info:
        return None
    path = cache / (engine + '-pw.json')
    if not path.is_file() or not path.with_suffix('.exit').is_file() or path.with_suffix('.exit').read_text().strip() != '0':
        return None
    rows = unique(playwright_rows(json.loads(path.read_text())))
    if rows.keys() != expected or any(v[0] not in ('pass','skip','expected-failure') for v in rows.values()):
        return None
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--suite', choices=tuple(SUITES), default='dom')
    parser.add_argument('--browser', choices=(*ENGINES, 'all'), default='all')
    parser.add_argument('--workers', type=int, default=1, choices=range(1, 5))
    parser.add_argument('--shard', default='1/1')
    parser.add_argument('--catalog', type=Path, required=True)
    parser.add_argument('--reuse-reference', type=Path, help='Previous trusted matrix directory with matching inputs')
    parser.add_argument('--out', type=Path, required=True)
    args = parser.parse_args()
    check_pin()
    catalog = json.loads(args.catalog.read_text())
    files = shard(SUITES[args.suite], args.shard)
    if args.suite == 'events':
        if args.browser not in ('all','chromium'):
            parser.error('Event tests run once under the Chromium project label')
        args.browser = 'chromium'
    engines = ENGINES if args.browser == 'all' else [args.browser]
    wanted = catalog_keys(catalog, files, engines)
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    info = fingerprint(files, args.workers)
    (out / 'inputs.json').write_text(json.dumps(info, indent=2))
    (out / 'scope.json').write_text(json.dumps(audit(catalog, out, FILES), indent=2))
    pw, bw = {}, {}
    failed = False
    for engine in engines:
        expected = catalog_keys(catalog, files, [engine])
        old = cached_reference(args.reuse_reference, info, engine, expected)
        for label, runner, parse, rows in [('pw',reference,playwright_rows,pw), ('bw',native,blood_rows,bw)]:
            output = out / (engine + '-' + label + '.json')
            if label == 'pw' and old:
                print(engine, 'using reference', old)
                shutil.copyfile(old, output)
                result = 0
            elif label == 'pw':
                with tempfile.TemporaryDirectory(prefix='pw-reference-') as tmp:
                    result = runner(Path(tmp), files, engine, args.workers, output)
            else:
                result = runner(files, engine, args.workers, output)
            print(engine, label, 'exit', result, flush=True)
            output.with_suffix('.exit').write_text(str(result))
            failed |= result != 0
            try:
                current = unique(parse(json.loads(output.read_text())))
                if any(k[2] != engine for k in current):
                    raise ValueError('Wrong engine')
                rows.update(current)
            except (OSError, KeyError, ValueError) as error:
                print('Invalid report:', error, file=sys.stderr)
                failed = True
    summary = compare(out, bw, pw, wanted)
    print(summary)
    return int(failed or any(not v.startswith('matching-') for v in summary['counts']))


if __name__ == '__main__':
    sys.exit(main())
