"""One-worker runner cost on macOS, with no browser or network calls.

Example from the local source tree after building the release runner:
  python3 bench/runner.py --pairs 20 --out .reference/runner-data.json
  python3 bench/runner.py --check evidence/runner.json
The child environment is intentionally minimal. No packages are installed.
"""
import argparse
from collections import Counter
import ctypes
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import shutil
import signal
import subprocess as sp
import tempfile
import threading
import time

# The same unmodified TypeScript source is passed to the two CLIs.
SPEC = """import { test as base, expect } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const test = base.extend<{ cart: number[] }, { ledger: number[][] }>({
  ledger: [async ({}, use) => {
    const rows: number[][] = [];
    await use(rows);
    expect(rows.length).toBe(32);
    writeFileSync(process.env.EVIDENCE!, JSON.stringify(rows));
  }, {scope: 'worker'}],
  cart: async ({}, use) => {
    const lines: number[] = [];
    await use(lines);
    expect(lines.length).toBe(2);
  },
});
test.beforeEach(({cart}) => { expect(cart).toEqual([]); });
for (let i = 0; i < 32; ++i) {
  test('order ' + i, ({cart, ledger}, info) => {
    expect(ledger.length).toBe(i);
    cart.push(100 + i, 50 * (i + 1));
    const total = cart.reduce((sum, item) => sum + item, 0);
    expect(total).toBe(150 + 51 * i);
    ledger.push([i, total, info.workerIndex, info.parallelIndex, info.retry]);
  });
}
"""
TITLES = ['order ' + str(i) for i in range(32)]
ROWS = [[i, 150 + 51*i, 0, 0, 0] for i in range(32)]
def digest(value):
    return hashlib.sha256(value).hexdigest()

def validate(report, who, evidence):
    stats = report['stats']
    if (stats['expected'] != 32 or stats['unexpected'] or stats['flaky'] or stats.get('skipped')
            or report.get('errors') or evidence != ROWS):
        raise ValueError(f'Failed semantic checks for {who}: {stats}, {evidence}')
    if who == 'playwright':
        suite, = report['suites']
        specs = suite['specs']
        if report['config']['workers'] != 1 or suite.get('suites'):
            raise ValueError('Unexpected worker count or suite nesting')
    else:
        specs = report['specs']
    if [spec['title'] for spec in specs] != TITLES:
        raise ValueError('Different titles or test order')
    for spec in specs:
        if who == 'playwright':
            test, = spec['tests']
            result, = test['results']
            if test['expectedStatus'] != 'passed' or test['status'] != 'expected' or not spec['ok']:
                raise ValueError(spec)
        else:
            result, = spec['attempts']
            if spec['outcome'] != 'expected':
                raise ValueError(spec)
        if result['status'] != 'passed' or result['retry']:
            raise ValueError(spec)

# Darwin proc_pidinfo(PROC_PIDTASKINFO): 96 bytes, RSS is field 2 (uint64).
# Only the measured PID and its current descendants are queried.
def tree(lib, root):
    seen = set()
    todo = [root]
    rss = count = 0
    while todo:
        pid = todo.pop()
        if pid in seen or pid < 1:
            continue
        seen.add(pid)
        info = (ctypes.c_uint64 * 12)()
        if lib.proc_pidinfo(pid, 4, 0, info, ctypes.sizeof(info)) == ctypes.sizeof(info):
            rss += info[1]
            count += 1
        children = (ctypes.c_int * 256)()
        n = lib.proc_listchildpids(pid, children, ctypes.sizeof(children))
        if n >= len(children):
            raise RuntimeError('Process tree exceeds measurement limit')
        todo.extend(children[:max(n,0)])
    return rss, count

def run_measured(lib, command, here, env):
    snapshots = []
    errors = []
    done = threading.Event()
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as err:
        def monitor():
            try:
                while not done.is_set():
                    snapshots.append(tree(lib, proc.pid))
                    if time.perf_counter_ns() - start > 20_000_000_000:
                        raise TimeoutError('Runner did not finish in 20 seconds')
                    done.wait(.005)
            except Exception as exc:
                errors.append(str(exc))
                if not done.is_set():
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
        sampler = threading.Thread(target=monitor)
        start = time.perf_counter_ns()
        proc = sp.Popen(command, cwd=here, env=env, stdout=output, stderr=err, start_new_session=True)
        sampler.start()
        try:
            status = proc.wait()
            elapsed = (time.perf_counter_ns() - start) / 1e6
        finally:
            done.set()
            sampler.join()
        err.seek(0)
        output.seek(0)
        if errors or status:
            raise RuntimeError((errors,status,err.read().decode()[:1000], output.read().decode()[:1200]))
        stdout=output.read()
    peak = max(value for value, _ in snapshots)
    processes = max(count for _, count in snapshots)
    if processes < 2 or not peak:
        raise ValueError('Process tree sampling failed')
    return stdout, dict(ms=round(elapsed,3), peak_tree_rss_mib=round(peak/(1024**2),3),
                        max_processes=processes, samples=len(snapshots), load_1min=round(os.getloadavg()[0],2))

def measure(lib, root, node, cli, here, who, mode, run, pos):
    home = here / who
    scratch = home / 'tmp'
    scratch.mkdir(parents=True, exist_ok=True)
    evidence = home / (mode + '.json')
    env = dict(PATH=str(node.parent) + ':/usr/bin:/bin', HOME=str(home), TMPDIR=str(scratch),
               EVIDENCE=str(evidence), LANG='en_US.UTF-8')
    args = ['--workers','1','--retries','0','--timeout','10000']
    if who == 'blood':
        command = [str(root/'runner/runner'), '--reuse-browser','--json', *args,
                   '--last-failed-file',str(home/'last.json'),'suite/runner.spec.ts']
    else:
        command = [str(node),str(cli),'test',*args,'--reporter','json','--output',str(home/'results'),
                   'suite/runner.spec.ts']
    stdout, metrics = run_measured(lib,command,here,env)
    facts = evidence.read_bytes()
    validate(json.loads(stdout), who, json.loads(facts))
    return dict(pair=run, position=pos, runner=who, mode=mode, **metrics,
                passed=32, retries=0, skipped=0, proof_sha256=digest(facts))

def summarize(values):
    values = sorted(values)
    return {f'p{q}':values[math.ceil(q*len(values)/100)-1] for q in (50,95)}

def checked_summary(data):
    pairs = data['pairs']
    if not (1 <= pairs <= 40 and data['workers'] == 1 and data['engine'] == 'none'
            and data['fixture_sha256'] == digest(SPEC.encode()) and data['rows'] == ROWS
            and data['tests'] == len(ROWS)):
        raise ValueError('Different fixture or settings')
    proof = digest(json.dumps(ROWS, separators=(',', ':')).encode())
    slots = Counter()
    for row in data['records']:
        if (row['proof_sha256'] != proof or row['passed'] != len(ROWS) or row['skipped'] or row['retries']
                or row['samples'] < 2 or row['max_processes'] < 2
                or not all(0 < row[key] < math.inf for key in ('ms', 'peak_tree_rss_mib'))):
            raise ValueError('Invalid measurement or test results')
        slots[row['pair'], row['mode'], row['runner'], row['position']] += 1
    expected = Counter((i, mode, who, (i + warm + second) % 2)
                       for i in range(pairs) for warm, mode in enumerate(('cold', 'warm'))
                       for second, who in enumerate(('blood', 'playwright')))
    if slots != expected:
        raise ValueError('Missing, duplicate or unbalanced measurements')
    return {mode:{who:{field:summarize([r[field] for r in data['records'] if r['runner']==who and r['mode']==mode])
                       for field in ('ms','peak_tree_rss_mib')} for who in ('blood','playwright')}
            for mode in ('cold','warm')}

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pairs', type=int, default=20)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    action = parser.add_mutually_exclusive_group(required=True)
    action.add_argument('--out', type=Path)
    action.add_argument('--check', type=Path)
    args = parser.parse_args()
    if args.check:
        data = json.loads(args.check.read_text())
        if not data['complete'] or data['summary'] != checked_summary(data):
            raise ValueError('Incomplete run or inconsistent results')
        print(json.dumps(data['summary']))
        return
    if not 1 <= args.pairs <= 40 or platform.system() != 'Darwin':
        parser.error('Requires macOS, 1..40 cold/warm pairs')
    root = args.root.resolve()
    lib = ctypes.CDLL('/usr/lib/libproc.dylib')
    node = Path(shutil.which('node'))
    cli = root / 'bench/node_modules/@playwright/test/cli.js'
    version = json.loads((cli.parent/'package.json').read_text())['version']
    if version != json.loads((root/'bench/package.json').read_text())['devDependencies']['@playwright/test']:
        raise RuntimeError('Playwright version mismatch')
    records = []
    result = dict(playwright=version, node=sp.check_output([node,'--version'],text=True).strip(),
      blood_binary_sha256=digest((root/'runner/runner').read_bytes()), fixture_sha256=digest(SPEC.encode()),
      os=platform.system()+' '+platform.release()+' '+platform.machine(),
      concurrency=1, engine='none', workers=1, tests=32, pairs=args.pairs, rows=ROWS,
      logical_cpus=os.cpu_count(), start_utc=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
      metric='CLI launch through exit, fresh process per invocation. Nearest-rank percentiles. RSS sums live process tree including shared pages, sampled at ~5 ms intervals.',
      setup='Fresh temporary working directory per pair. First use of private compile and transform caches is cold. Warm reuses local caches, not the process. System file cache unrestricted. Fixed declaration and event order with one shared worker and fresh test fixtures.',
      records=records, load_start=os.getloadavg(), complete=False)
    if args.out.exists():
        raise FileExistsError(args.out)
    start = time.monotonic()
    for i in range(args.pairs):
        with tempfile.TemporaryDirectory(prefix='blood-offline-') as name:
            here=Path(name).resolve()
            (here/'suite').mkdir()
            (here/'client').symlink_to(root/'client', target_is_directory=True)
            (here/'node_modules').symlink_to(root/'bench/node_modules', target_is_directory=True)
            (here/'suite/runner.spec.ts').write_text(SPEC)
            (here/'playwright.config.mjs').write_text("export default { testDir:'./suite', fullyParallel:false };")
            names=['blood','playwright']
            if i%2: names.reverse()
            for mode in ('cold','warm'):
                for pos, who in enumerate(names):
                    if time.monotonic() - start > 300: raise TimeoutError('Total measurement budget reached')
                    records.append(measure(lib, root, node, cli, here, who, mode, i, pos))
                    args.out.write_text(json.dumps(result, indent=2))
                names.reverse()
            print('validated pair',i+1,flush=True)
    result['summary'] = checked_summary(result)
    result.update(load_end=os.getloadavg(), complete=True, finish_utc=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime()))
    args.out.write_text(json.dumps(result, indent=2))
    print(json.dumps(result['summary']))
if __name__ == '__main__':
    main()
