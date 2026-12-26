"""Join pinned catalog and *observed* test attempts without counting missing rows as skips."""
from collections import Counter
import csv
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess

from parity_scope import DECISIONS
from suite_discovery import REFERENCE, ROOT


def case_id(path, title):
    # The native report has no upstream project id. Preserve both identities.
    return sha256((path + '\0' + title).encode()).hexdigest()[:24]


def unique(rows):
    observed = {}
    for key, result in rows:
        if key in observed:
            raise ValueError(f'Duplicate case: {key}')
        observed[key] = result
    return observed


def first_blocker(error):
    error = re.sub(r'\x1b\[[0-9;]*m', '', error)
    # Classify explicit adapter rejections before examining assertion text.
    match = re.match(r'^Error: Unsupported (?:inline )?(?:option|method|fixture|argument|reporter):? ([^\s]+)', error)
    if match:
        return 'unsupported: ' + match[1]
    if error.startswith('Error: Inline blob report merging is unsupported'):
        return 'unsupported: inline blob merge'
    for pattern, kind in [
        (r"Cannot read properties of undefined \(reading '([^']+)'\)", 'missing member'),
        (r'(\S+) is not a function', 'missing method'),
        (r'Cannot find (?:package|module) ([^\s]+)', 'module'),
        (r'(?:Unknown|Unsupported) (?:option|method|fixture) ([^\s]+)', 'unsupported'),
    ]:
        match = re.search(pattern, error)
        if match:
            return f'{kind}: {match[1]}'
    for line in error.splitlines():
        if re.match(r'^\w*Error\b', line):
            return line[:160]
    return error.splitlines()[0][:160] if error else 'no diagnostic'


def blood_rows(report):
    for spec in report['specs']:
        path = Path(spec['path']).resolve().relative_to((ROOT / 'tests').resolve()).as_posix()
        if 'error' in spec:
            raise ValueError(f'Discovery failed for {path}')
        attempt, = spec['attempts']
        if attempt['retry']:
            raise ValueError('Unexpected retry')
        status = {'passed':'pass', 'skipped':'skip', 'expectedFailure':'expected-failure',
                  'unexpectedPass':'unexpected-pass', 'failed':'fail', 'timedOut':'timeout'}[attempt['status']]
        cause = ''
        if status in ('fail', 'timeout'):
            cause = first_blocker(attempt.get('stderr') or attempt.get('error', ''))
            if cause.startswith(('missing member:', 'missing method:', 'unsupported:')):
                status = 'unsupported'
            if cause.startswith('module:') or re.search(r'\b(?:EADDRINUSE|EMFILE|ENFILE|ENOSPC)\b', cause):
                status = 'infra'
        yield (path, spec['title'], spec['browser']), (status, cause)


def playwright_rows(report):
    if report['errors']:
        raise ValueError('Playwright infrastructure errors, see raw JSON')

    def visit(suite, prefix):
        for spec in suite['specs']:
            name = ' › '.join((*prefix, spec['title']))
            for test in spec['tests']:
                result, = test['results']
                if result['retry']:
                    raise ValueError('Unexpected retry')
                status = {'passed':'pass', 'skipped':'skip', 'failed':'fail',
                          'timedOut':'timeout', 'interrupted':'infra'}[result['status']]
                if test['expectedStatus'] == 'failed' and status in ('fail', 'pass'):
                    status = 'expected-failure' if status == 'fail' else 'unexpected-pass'
                yield (spec['file'], name, test['projectName']), (status, spec['id'])
        for child in suite.get('suites', []):
            yield from visit(child, prefix + ((child['title'],) if child['title'] else ()))

    for suite in report['suites']:
        yield from visit(suite, ())


def compare(out, native, reference, expected):
    rows = []
    counts = Counter()
    for path, title, engine in sorted(expected | set(native) | set(reference)):
        key = (path, title, engine)
        status, cause = native.get(key, ('infra', 'missing Bloodwright result'))
        pw, pid = reference.get(key, ('infra', ''))
        if key not in expected or 'infra' in (pw, status):
            verdict = 'infra'
        elif pw in ('fail', 'timeout', 'unexpected-pass'):
            verdict = 'reference-failure'
        elif pw == status and pw in ('pass', 'skip', 'expected-failure'):
            verdict = 'matching-' + status
        else:
            verdict = 'difference'
        counts[verdict] += 1
        rows.append([path, case_id(path, title), pid, title, engine, pw, status, cause, verdict])
    with (out / 'matrix.csv').open('w', newline='') as f:
        writer = csv.writer(f)
        writer.writerow(['file','caseId','playwrightId','title','project','playwright','bloodwright','firstBlocker','comparison'])
        writer.writerows(rows)
    summary = {'reference':REFERENCE, 'cases':len(rows), 'counts':dict(counts),
               'blockers':dict(Counter(row[-2] for row in rows if row[-2]).most_common())}
    (out / 'comparison.json').write_text(json.dumps(summary, indent=2) + '\n')
    return summary


def catalog_keys(catalog, files, engines):
    if catalog['reference'] != REFERENCE or not files:
        raise ValueError('Unexpected catalog or empty selection')
    keys = set()
    for path in files:
        item = catalog['results'][path]
        titles = item.get('titles', [])
        if item['status'] != 'listed' or not titles or len(set(titles)) != item['tests']:
            raise ValueError(f'Incomplete catalog for {path}')
        keys.update((path, title, engine) for engine in engines for title in titles)
    return keys


def boundary(path, reviewed):
    # A rejection-only triage. No keyword scan can authorize execution.
    if path in reviewed:
        return 'reviewed-local', ''
    suite = path.split('/')[0]
    if suite in ('installation', 'android', 'electron', 'extension', 'stress'):
        return 'excluded', 'installation, device, special runtime or stress'
    text = (ROOT / 'tests' / path).read_text()
    if re.search(r'authenticat|login|log.in\b|sign.in\b|password|credential|secret|webauthn|'
                 r'security|sandbox|certificate|\bcsp\b|cross.origin|\bcors\b|vulnerab|\bxss\b',
                 path + '\n' + text, re.I):
        return 'excluded', 'security or login indicator'
    # Ignore license and issue references, not executable network calls.
    text = re.sub(r'https?://(?:www.apache.org/licenses/|github.com/microsoft/playwright/issues/)\S+', '', text)
    if re.search(r'(?:https?|wss?)://(?!localhost\b|127\.0\.0\.1\b|\[::1\]|\$\{server\.)[\w.-]+', text) or \
            re.search('connect|proxy|remote|selenium|webview|webdriver', path):
        return 'excluded', 'nonlocal URL or remote transport indicator'
    # Explicit, pinned review decisions never add to the executable suites.
    return DECISIONS.get(path, ('review-required', 'not in the reviewed inventory'))


def audit(catalog, out, reviewed, prior=None):
    if catalog['reference'] != REFERENCE or catalog['executedTests'] != 0:
        raise ValueError('Expected pinned discovery, not execution evidence')
    tracked = set(subprocess.check_output(
        ['git', '-C', ROOT / 'tests', 'ls-files', '--', '*.spec.ts', '*.spec.js'], text=True).splitlines())
    if tracked != set(catalog['results']):
        raise ValueError('Expected the entire pinned spec catalog')
    groups = Counter()
    seen = set()
    with (out / 'catalog.csv').open('w', newline='') as stream, (out / 'files.csv').open('w', newline='') as files:
        tests = csv.writer(stream)
        tests.writerow(['file','caseId','title','boundary','reason'])
        table = csv.writer(files)
        table.writerow(['file','sha256','cases','boundary','reason','priorDiscoveryBlocker'])
        for path, item in sorted(catalog['results'].items()):
            group, reason = boundary(path, reviewed)
            catalog_keys(catalog, [path], ['discovery'])
            digest = sha256((ROOT / 'tests' / path).read_bytes()).hexdigest()
            error = prior['results'][path].get('error', '') if prior else ''
            table.writerow([path, digest, item['tests'], group, reason, error])
            groups[group, reason] += 1
            for title in item['titles']:
                key = case_id(path, title)
                if key in seen:
                    raise ValueError('Duplicate case id')
                seen.add(key)
                tests.writerow([path, key, title, group, reason])
    return {'files':sum(groups.values()), 'tests':len(seen),
            'groups':[{'scope':g, 'reason':r, 'files':n} for (g,r),n in groups.most_common()]}
