"""Offline comparison of audited, unchanged reporter and fixture specs. One outer project and worker."""
import argparse
import hashlib
import json
import os
import shlex
from pathlib import Path
import shutil
import subprocess
import tempfile

from parity_matrix import BENCH, BROWSERS, ROOT, INLINE as SPECS, cached_reference, check_pin, fingerprint, native
from parity_report import blood_rows, catalog_keys, compare, playwright_rows, unique


def reference(work, files, deps, output):
    # The upstream fixture invokes the CLI again, including merge-reports.
    modules = work / 'node_modules'
    modules.mkdir()
    for package in ('@playwright', 'playwright', 'playwright-core'):
        (modules / package).symlink_to(BENCH / package)
    for package in ('xml2js', 'colors', 'yauzl', 'get-stream'):
        (modules / package).symlink_to(Path('tools/reference-deps/node_modules').resolve() / package)
    for package in ('ws', 'mime', 'debug'):
        (modules / package).symlink_to(deps / package)
    packages = work / 'packages'
    packages.mkdir()
    (packages / 'playwright-test').symlink_to(BENCH / '@playwright/test')
    (packages / 'playwright-core').symlink_to(BENCH / 'playwright-core')
    if SPECS['failures'] in files:
        helper = Path('packages/utils/third_party/extractZip.ts')
        (work / helper).parent.mkdir(parents=True)
        shutil.copyfile(ROOT / helper, work / helper)
    for name in (*files, 'playwright-test/playwright-test-fixtures.ts',
                 'playwright-test/stable-test-runner/index.js', 'config/commonFixtures.ts',
                 'config/serverFixtures.ts', 'config/utils.ts', 'config/testserver/index.ts',
                 'config/proxy.ts', 'third_party/proxy/index.ts'):
        dest = work / 'tests' / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT / 'tests' / name, dest)
    (work / 'tests/playwright-test/stable-test-runner/node_modules').symlink_to(modules)
    if SPECS['golden'] in files:
        for folder in ('playwright-test/assets', 'image_tools/fixtures'):
            shutil.copytree(ROOT / 'tests' / folder, work / 'tests' / folder)
        # runTSC resolves tsc and the Node types from the enclosing project.
        (modules / 'typescript').symlink_to(BENCH / 'typescript')
        (modules / '@types').symlink_to(BENCH / '@types')
        (modules / '.bin').mkdir()
        (modules / '.bin/tsc').symlink_to(BENCH / 'typescript/bin/tsc')
    # The upstream child fixture clears NODE_OPTIONS. Keep Chromium sandboxed
    # in the small number of synthetic blank-page children too.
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
    node = shutil.which('node')
    wrapper = work / 'node'
    wrapper.write_text('#!/bin/sh\nexec ' + shlex.quote(node) + ' --require ' + shlex.quote(str(guard)) + ' "$@"\n')
    wrapper.chmod(0o700)
    env = dict(PATH=str(work)+os.pathsep+os.environ['PATH'], HOME=str(work), FORCE_COLOR='1',
               PLAYWRIGHT_BROWSERS_PATH=str(BROWSERS))
    # golden.spec.ts asserts output paths that contain its upstream project name.
    folder = project = 'playwright-test' if SPECS['golden'] in files else None
    config = {'testDir':'./tests/' + (folder or ''), 'workers':1, 'retries':0, 'timeout':15000,
              'reporter':[['json', {'outputFile':str(output)}]], 'projects':[{'name':project or 'chromium'}]}
    (work / 'playwright.config.cjs').write_text('module.exports = ' + json.dumps(config))
    code = subprocess.run([wrapper, BENCH / '@playwright/test/cli.js', 'test'], cwd=work, env=env, timeout=600).returncode
    if folder and output.exists():
        report = json.loads(output.read_text())
        for suite in report['suites']:
            catalog_names(suite, folder)
        output.write_text(json.dumps(report))
    return code


def catalog_names(suite, folder):
    if suite['title'] == suite['file']:
        suite['title'] = folder + '/' + suite['title']
    for item in (suite, *suite['specs']):
        item['file'] = folder + '/' + item['file']
    for spec in suite['specs']:
        for test in spec['tests']:
            test['projectName'] = 'chromium'
    for child in suite.get('suites', []):
        catalog_names(child, folder)


def inputs(files, deps):
    info = fingerprint(files, 1)
    info['harness'] = hashlib.sha256(Path(__file__).read_bytes()).hexdigest()
    info['dependencies'] = {}
    for folder, packages in [(deps, ['mime', 'ws', 'debug']), (Path('tools/reference-deps/node_modules'), ['xml2js', 'colors', 'yauzl', 'get-stream'])]:
        for package in packages:
            info['dependencies'][package] = json.loads((folder / package / 'package.json').read_text())['version']
    return info


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--suite', required=True, choices=SPECS)
    parser.add_argument('--deps', type=Path, required=True, help='Offline node_modules directory for the original fixture imports')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--catalog', type=Path, required=True)
    parser.add_argument('--reuse-reference', type=Path)
    args = parser.parse_args()
    check_pin()
    files = [SPECS[args.suite]]
    expected = catalog_keys(json.loads(args.catalog.read_text()), files, ['chromium'])
    out, deps = args.out.resolve(), args.deps.resolve()
    out.mkdir(parents=True, exist_ok=False)
    info = inputs(files, deps)
    (out / 'inputs.json').write_text(json.dumps(info, indent=2))
    original = cached_reference(args.reuse_reference, info, 'chromium', expected)
    pw = out / 'chromium-pw.json'
    if original:
        shutil.copyfile(original, pw)
        pw_code = 0
    else:
        with tempfile.TemporaryDirectory(prefix='pw-report-') as tmp:
            pw_code = reference(Path(tmp), files, deps, pw)
    pw.with_suffix('.exit').write_text(str(pw_code))
    bw = out / 'chromium-bw.json'
    bw_code = native(files, 'chromium', 1, bw, force_color=True)
    bw.with_suffix('.exit').write_text(str(bw_code))
    results = []
    failed = bool(pw_code or bw_code)
    for path, parse in [(bw, blood_rows), (pw, playwright_rows)]:
        try:
            rows = unique(parse(json.loads(path.read_text())))
        except (ValueError, KeyError, OSError) as exc:
            print('Invalid report', path, exc)
            rows, failed = {}, True
        results.append(rows)
    summary = compare(out, *results, expected)
    print(summary)
    return int(failed or any(not key.startswith('matching-') for key in summary['counts']))


if __name__ == '__main__':
    raise SystemExit(main())
