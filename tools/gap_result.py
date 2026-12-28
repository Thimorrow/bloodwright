"""Classify a Blood runner JSON report for one upstream spec file on one engine."""
from collections import Counter

GOOD = {'passed': 'expected', 'expectedFailure': 'expected', 'skipped': 'skipped'}
BAD = ('failed', 'timedOut', 'unexpectedPass')
OUTCOMES = ('expected', 'unexpected', 'flaky', 'skipped')


def is_count(value):
    return type(value) is int and value >= 0


def valid_attempts(attempts):
    return isinstance(attempts, list) and bool(attempts) and all(
        isinstance(a, dict) and is_count(a.get('retry')) and a['retry'] == i
        and isinstance(a.get('status'), str) and (a['status'] in GOOD or a['status'] in BAD)
        and all(isinstance(a.get(key, ''), str) for key in ('error', 'stderr'))
        for i, a in enumerate(attempts))


def expected_outcome(statuses):
    """Apply the runner's rules. None means that it cannot emit this sequence."""
    *earlier, last = statuses
    if any(status in GOOD for status in earlier):
        return None
    if last in BAD:
        return 'unexpected'
    return 'flaky' if earlier and last != 'skipped' else GOOD[last]


def inspect_report(report, path, browser, cases, exit_code):
    """Return status, raw errors and attempt counts.

    'passed' needs every case exactly once, no retries and at least one real pass.
    'failed' means a complete run with failures or flakes. Any report that cannot
    be trusted as a complete run is 'incomplete', even if some cases failed.
    """
    counts, outcomes, titles = Counter(), Counter(), Counter()
    raw, problems = [], []
    bad = False
    report = report if isinstance(report, dict) else {}
    stats, specs = report.get('stats'), report.get('specs')
    if not isinstance(stats, dict) or not isinstance(specs, list):
        problems.append('Malformed report')
        stats, specs = {}, []
    for spec in specs:
        if not (isinstance(spec, dict) and all(isinstance(spec.get(key), str)
                for key in ('path', 'title', 'browser', 'outcome')) and valid_attempts(spec.get('attempts'))):
            problems.append('Malformed case')
            continue
        title, attempts = spec['title'], spec['attempts']
        # Discovery errors have no browser, so they also end up here.
        if not ('/' + spec['path']).endswith('/tests/' + path) or spec['browser'] != browser:
            problems.append(f"Unexpected case {spec['path']} [{spec['browser']}] {title}")
        titles[title] += 1
        outcomes[spec['outcome']] += 1
        statuses = [a['status'] for a in attempts]
        counts.update(statuses)
        if spec['outcome'] != expected_outcome(statuses):
            problems.append(f"Outcome {spec['outcome']} disagrees with attempts: {title}")
        for attempt in attempts:
            if attempt['status'] in BAD:
                bad = True
                # Reused hosts put the actual failure in stderr.
                raw.extend(text for text in (attempt.get('error'), attempt.get('stderr')) if text)
    problems.extend('Duplicate case: ' + title for title, n in titles.items() if n > 1)
    if not is_count(cases) or len(specs) != cases:
        problems.append(f'Expected {cases} cases, got {len(specs)}')
    # The runner omits skipped when it is zero.
    totals = {key: stats.get(key, 0 if key == 'skipped' else None) for key in OUTCOMES}
    if not all(is_count(n) and n == outcomes[key] for key, n in totals.items()):
        problems.append('Stats disagree with cases')
    if not bad and not counts['passed']:
        problems.append('No passing case')
    # Flakes exit with 0 unless --fail-on-flaky-tests is set.
    allowed = (1,) if outcomes['unexpected'] else (0, 1) if bad else (0,)
    if type(exit_code) is not int or exit_code not in allowed:
        problems.append(f'Unexpected runner exit code {exit_code}')
    status = 'incomplete' if problems else 'failed' if bad else 'passed'
    return {'status': status, 'errors': raw + problems, 'counts': {k: n for k, n in counts.items() if n}}
