"""Plan or probe unverified upstream files. Results never update coverage."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path
import subprocess
import sys
from threading import Event
import time
import uuid

from gap_errors import fingerprint
from gap_plan import plan
from gap_process import run_bounded
from gap_reference import verify_reference
from gap_result import inspect_report

ROOT = Path('.reference')


def summarize(rows):
    groups = defaultdict(set)
    for row in rows:
        for error in row['errors']:
            groups[error].add(row['path'])
    return {'totals': dict(Counter(row['status'] for row in rows)),
            'blockers': [{'key': key, 'files': sorted(paths)} for key, paths in
                         sorted(groups.items(), key=lambda pair: (-len(pair[1]), pair[0]))],
            'results': rows}


def read_result(name, path, browser, cases, code):
    try:
        report = json.loads((ROOT / (name + '.json')).read_text())
    except (OSError, ValueError):
        report = None
    result = inspect_report(report, path, browser, cases, code)
    errors = result.pop('errors')
    if code == 124:
        errors = ['File deadline exceeded']
    elif report is None:
        for ext in ('.log', '.out'):
            log = ROOT / (name + ext)
            if log.exists() and log.stat().st_size:
                errors = [log.read_text(errors='replace')[-3000:]]
                break
    # Discovery emits a synthetic case with no browser. Group the cause once.
    discovery = [e for e in errors if e.startswith('Discovery failed:')]
    if discovery:
        errors = discovery
    keys = sorted({fingerprint(e) for e in errors if e.strip()})
    if len(keys) > 1 and 'Test failed' in keys:
        keys.remove('Test failed')
    if result['status'] != 'passed' and not keys:
        keys = ['No diagnostic']
    return dict(result, errors=keys, path=path, browser=browser, exit=code, report=name)


def select(gaps, evidence, args):
    if not args.files and not args.blocker:
        selected = gaps
    else:
        selected = subset(gaps, evidence, args)
    part, total = map(int, args.shard.split('/'))
    if not 1 <= part <= total <= 10:
        raise ValueError('Expected shard I/N with 1 <= I <= N <= 10')
    paths = plan(selected, evidence, total)[part - 1]
    if not paths:
        raise ValueError('No matching candidates in shard')
    return paths


def subset(gaps, evidence, args):
    paths = plan(gaps, evidence)[0]
    if args.files:
        missing = set(args.files) - set(paths)
        if missing:
            raise ValueError(f'Not current candidates: {sorted(missing)}')
        paths = list(dict.fromkeys(args.files))
    if args.blocker:
        paths = [p for p in paths if p in args.blocker]
    if not paths:
        raise ValueError('No matching candidates')
    return {'suites': [dict(s, candidates=[p for p in s['candidates'] if p in paths])
                       for s in gaps['suites']]}


def affected(report, number, revision):
    if report['reference'] != revision:
        raise ValueError('Blocker report uses a different reference')
    if number < 1 or number > len(report['blockers']):
        raise ValueError('Unknown blocker number')
    key = report['blockers'][number - 1]['key']
    matches = defaultdict(set)
    for row in report['results']:
        if key in row['errors']:
            matches[row['path']].add(row['browser'])
    return matches


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('files', nargs='*', help='Exact candidate paths relative to tests/')
    parser.add_argument('--run', action='store_true', help='Execute trusted specs after one build')
    parser.add_argument('--shard', default='1/1', help='Balanced part I/N for separate checkouts')
    parser.add_argument('--jobs', default=1, type=int, choices=range(1, 11),
                        help='Parallel file processes. One runner worker per file.')
    parser.add_argument('--skip-build', action='store_true',
                        help='Skip ./pw build when binaries are already up to date')
    parser.add_argument('--seconds', default=120, type=int, help='Wall limit per file and engine')
    parser.add_argument('--browser', choices=['chromium', 'all'],
                        help='all adds Firefox and WebKit for library files')
    parser.add_argument('--blocker', nargs=2, metavar=('REPORT', 'NUMBER'))
    args = parser.parse_args()
    if args.seconds < 1:
        parser.error('Expected positive --seconds')
    evidence = json.loads(Path('evidence/test-files.json').read_text())
    gaps = json.loads(subprocess.check_output(['./pw', 'gaps', '--json']))
    try:
        if args.blocker:
            args.blocker = affected(json.loads(Path(args.blocker[0]).read_text()),
                                    int(args.blocker[1]), evidence['reference'])
            if not args.blocker:
                raise ValueError('Empty blocker')
        paths = select(gaps, evidence, args)
        verify_reference(ROOT / 'playwright', evidence['reference'], paths)
    except (ValueError, KeyError, OSError, TypeError, IndexError) as exc:
        parser.error(str(exc))
    if not args.run:
        print(json.dumps(paths, indent=2))
        return 0
    tasks = []
    for path in paths:
        engines = ['chromium', 'firefox', 'webkit'] if path.startswith('library/') else ['chromium']
        if not args.browser and args.blocker:
            engines = [engine for engine in engines if engine in args.blocker[path]]
        elif args.browser != 'all':
            engines = ['chromium']
        tasks.extend((path, engine) for engine in engines)
    if not tasks:
        parser.error('No matching engines')
    if not args.skip_build:
        subprocess.run(['./pw', 'build'], check=True)
    prefix = 'probe-' + uuid.uuid4().hex[:12]
    output = ROOT / (prefix + '.json')
    rows = []
    print(output, flush=True)
    stop = Event()

    def probe(index, path, engine):
        name = f'{prefix}-{index}'
        command = [sys.executable, 'tools/conformance.py', '--workers', '1', '--browser', engine,
                   '--timeout', '15000' if path.startswith('library/') else '46000', '--report', name, path]
        started = time.monotonic()
        code = run_bounded(command, args.seconds, ROOT / (name + '.out'), stop)
        row = read_result(name, path, engine, evidence['files'][path]['cases'], code)
        row['seconds'] = round(time.monotonic() - started, 3)
        return row

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futures = [pool.submit(probe, i, *task) for i, task in enumerate(tasks)]
        try:
            for future in as_completed(futures):
                row = future.result()
                rows.append(row)
                print(row['browser'], row['path'], row['status'], row['counts'], flush=True)
                data = dict(summarize(rows), reference=evidence['reference'], planned=tasks,
                            jobs=args.jobs, timeout=args.seconds, complete=len(rows) == len(tasks))
                temp = output.with_suffix('.tmp')
                temp.write_text(json.dumps(data, indent=2) + '\n')
                temp.replace(output)
        finally:
            stop.set()
            for future in futures:
                future.cancel()
    for i, group in enumerate(data['blockers'][:10], 1):
        print(i, len(group['files']), group['key'])
    print(output, data['totals'])
    return int(any(r['status'] != 'passed' for r in rows))


if __name__ == '__main__':
    sys.exit(main())
