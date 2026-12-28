"""Wall time, response bytes, and sampled RSS for a local interactive workflow."""
import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import time

ROOT = Path(__file__).resolve().parents[1]
url = (ROOT / 'examples' / 'fixture.html').as_uri()


def exchange(proc, **request):
    started = time.perf_counter_ns()
    proc.stdin.write((json.dumps(request) + '\n').encode())
    proc.stdin.flush()
    data = proc.stdout.readline()
    elapsed = (time.perf_counter_ns() - started) / 1e6
    if not data:
        raise RuntimeError('Agent disconnected')
    response = json.loads(data)
    if not response['ok'] or response['completed'] != len(request.get('actions', [])):
        raise RuntimeError(response)
    return response['observation'], elapsed, len(data)


def memory(pid):
    # ps reports KiB. Shared pages can be counted more than once in the tree.
    rows = subprocess.check_output(['ps', '-axo', 'pid=,ppid=,rss='], text=True).splitlines()
    table = [tuple(map(int, row.split())) for row in rows if row.strip()]
    tree = {pid}
    while True:
        before = len(tree)
        tree.update(child for child, parent, rss in table if parent in tree)
        if len(tree) == before:
            break
    return (next(rss for child, _, rss in table if child == pid),
            sum(rss for child, _, rss in table if child in tree))


def one(engine):
    started = time.perf_counter_ns()
    p = subprocess.Popen([ROOT / 'form-test'], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                         env={**os.environ, 'BLOOD_AGENT': '1', 'BLOOD_ENGINE': engine, 'BLOOD_FAST_FRAMES': '0'})
    try:
        initial, _, size = exchange(p, actions=[{'op':'goto','url':url}])
        first = (time.perf_counter_ns() - started) / 1e6
        controls = initial['page']['elements']
        def ref(role):
            candidate, = [c['ref'] for c in controls if c['role'] == role]
            return candidate
        field = ref('textbox')
        button = ref('button')
        delta, unchanged, small = exchange(p)
        if delta['kind'] != 'delta' or 'upsert' in delta:
            raise RuntimeError('The unmodified page changed')
        # Verify the same result twice. Only the transport shape differs.
        def actions(name):
            return [{'op':'fill','ref':field,'value':name},
                    {'op':'click','ref':button},
                    {'op':'expectText','selector':'output','value':'Hallo ' + name}]
        exchange(p, actions=actions('warmup'))
        driver, total = memory(p.pid)
        samples = dict(first_page_ms=first, full_bytes=size, delta_bytes=small,
                       unchanged_ms=unchanged, driver_rss_kib=driver, tree_rss_kib=total)
        for i in range(6):
            for batch in ([True, False] if i % 2 == 0 else [False, True]):
                plan = actions(f'Guest-{i}-{batch}')
                start = time.perf_counter_ns()
                if batch:
                    exchange(p, actions=plan)
                else:
                    for action in plan:
                        exchange(p, actions=[action])
                elapsed = (time.perf_counter_ns() - start) / 1e6
                key = 'batch_ms' if batch else 'three_requests_ms'
                samples.setdefault(key, []).append(elapsed)
        exchange(p, close=True)
        return samples
    finally:
        p.stdin.close()
        try:
            rc = p.wait(timeout=12)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
            raise
        finally:
            p.stdout.close()
        if rc:
            raise RuntimeError(f'agent exit {rc}')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--browser', choices=['chromium','firefox','webkit','blood'], default='chromium')
    parser.add_argument('--rounds', type=int, default=5)
    opts = parser.parse_args()
    if not 1 <= opts.rounds <= 100:
        parser.error('Use 1..100 rounds')
    rows = [one(opts.browser) for _ in range(opts.rounds)]
    medians = {}
    for key in rows[0]:
        measurements = [r[key] for r in rows]
        if isinstance(measurements[0], list):
            measurements = [x for group in measurements for x in group]
        medians[key] = round(statistics.median(measurements), 3)
    print(json.dumps(dict(engine=opts.browser, rounds=len(rows), medians=medians, samples=rows), indent=2))
