"""Measure the prebuilt project CLIs on matched local Chromium specs only."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import statistics
import subprocess
import tempfile
import threading
import time

from parity_matrix import BENCH, BROWSERS, ROOT, check_pin, fingerprint
from parity_report import catalog_keys, playwright_rows, unique

PAGES = tuple(f'page/locator-{name}.spec.ts'
              for name in ('click', 'convenience', 'element-handle', 'evaluate', 'list'))


def sample(pid, stop, peaks):
    # RSS is summed across the whole live tree, so shared pages may count twice.
    while not stop.is_set():
        tree = {}
        snapshot = subprocess.check_output(['/bin/ps', '-axo', 'pid=,ppid=,rss='], text=True)
        for line in snapshot.splitlines():
            child, parent, rss = map(int, line.split())
            tree.setdefault(parent, []).append((child, rss))
        todo = [pid]
        total = next((r for children in tree.values() for c,r in children if c == pid), 0)
        while todo:
            for child, size in tree.get(todo.pop(), []):
                total += size
                todo.append(child)
        peaks.append(total)
        stop.wait(.05)


def prepare(work):
    (work / 'node_modules').symlink_to(BENCH, target_is_directory=True)
    (work / 'tests/page').mkdir(parents=True)
    for path in PAGES:
        shutil.copyfile(ROOT / 'tests' / path, work / 'tests' / path)
    (work / 'tests/page/pageTest.ts').write_text("""
import {test as base, expect} from '@playwright/test';
export {expect};
export const test = base.extend({
  server:[async ({}, use) => {
    const {createServers} = await import(%s);
    const servers = await createServers();
    try { await use(servers.server); } finally { await servers.stop(); }
  }, {scope:'worker'}]
});
""" % json.dumps(str(Path('tools/reference-server.mjs').resolve())))
    (work / 'playwright.config.cjs').write_text("""
module.exports = {
  testDir:'tests', workers:1, timeout:15000, retries:0, globalTimeout:120000,
  reporter:[['json',{outputFile:process.env.RESULT_FILE}]],
  projects:[{name:'chromium', use:{browserName:'chromium', trace:'off',
    launchOptions:process.env.RUNNER_TYPE === 'pw' ? {chromiumSandbox:true} : {}}}]
};
""")
    # Keep the native runner's relative .blood/node-cache outside the checkout.
    bw = work / 'bloodwright'
    shutil.copytree('client', bw / 'client')
    for path in ('form-test', 'runner/runner', 'api/api'):
        (bw/path).parent.mkdir(exist_ok=True)
        shutil.copy2(path, bw/path)
    (bw/'bench').mkdir()
    (bw/'bench/node_modules').symlink_to(BENCH, target_is_directory=True)


def measure(work, name, engine, expected, out):
    home = work / engine
    home.mkdir(exist_ok=True)
    result = out / (name + '-' + engine + '.json')
    chromium, = BROWSERS.glob('chromium_headless_shell-1260/chrome-headless-shell-*/chrome-headless-shell')
    env = dict(PATH=os.environ['PATH'], HOME=str(home), RESULT_FILE=str(result), RUNNER_TYPE=engine,
               PLAYWRIGHT_TRANSFORM_CACHE_DIR=str(home/'transform'), NODE_COMPILE_CACHE=str(home/'node'),
               PLAYWRIGHT_BROWSERS_PATH=str(BROWSERS), CHROMIUM=str(chromium))
    command = (['node', BENCH/'@playwright/test/cli.js', 'test'] if engine == 'pw'
               else ['node', work/'bloodwright/client/project-cli.mjs', work])
    peaks = []
    stop = threading.Event()
    with (out / (name + '-' + engine + '.log')).open('w') as log:
        start = time.monotonic()
        child = subprocess.Popen(command, cwd=work, env=env, stdout=log, stderr=log, start_new_session=True)
        monitor = threading.Thread(target=sample, args=(child.pid, stop, peaks))
        monitor.start()
        try:
            code = child.wait(timeout=140)
            elapsed = time.monotonic() - start
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise
        finally:
            stop.set()
            monitor.join()
    if code or not peaks or not max(peaks):
        raise RuntimeError(f'{name} {engine}: exit {code}, check logs')
    report = json.loads(result.read_text())
    rows = unique(playwright_rows(report))
    if report['config']['workers'] != 1 or rows.keys() != expected or any(v[0] != 'pass' for v in rows.values()):
        raise RuntimeError('Workloads differ')
    return {'elapsedSeconds':elapsed, 'sampledPeakMiB':max(peaks) / 1024, 'samples':len(peaks),
            'passed':len(rows), 'ids':[v[1] for v in rows.values()]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--catalog', type=Path, required=True)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--pairs', type=int, default=4, choices=range(2, 11))
    args = parser.parse_args()
    check_pin()
    expected = catalog_keys(json.loads(args.catalog.read_text()), PAGES, ['chromium'])
    out = args.out.resolve()
    out.mkdir(parents=True)
    (out/'inputs.json').write_text(json.dumps(fingerprint(PAGES, 1), indent=2))
    results = []
    for pair in range(args.pairs):
        with tempfile.TemporaryDirectory(prefix='paired-') as tmp:
            work = Path(tmp)
            prepare(work)
            for phase in ('cold', 'warm'):
                order = ('pw', 'bw') if pair % 2 == 0 else ('bw', 'pw')
                values = {e:measure(work, f'{pair}-{phase}', e, expected, out) for e in order}
                if values['pw']['ids'] != values['bw']['ids']:
                    raise RuntimeError('Test IDs or order differ')
                for value in values.values():
                    del value['ids']
                row = dict(pair=pair, phase=phase, order=order, **values)
                print(row, flush=True)
                results.append(row)
                (out/'pairs.json').write_text(json.dumps(results, indent=2))
    for phase in ('cold','warm'):
        for engine in ('pw','bw'):
            print(phase, engine, {key:statistics.median(r[engine][key] for r in results if r['phase'] == phase)
                                  for key in ('elapsedSeconds','sampledPeakMiB')})


if __name__ == '__main__':
    main()
