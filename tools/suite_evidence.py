"""Summarize discovery and complete conformance runs without copying paths or raw test output."""
import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import subprocess

from conformance import SUITES
from suite_discovery import REFERENCE, ROOT
from upstream_inventory import inventory


def require(condition, message):
    if not condition:
        raise ValueError(message)


def summarize(name, cases, matrix, report):
    names = {('' if '/' in key else 'page/') + key + '.spec.ts': n for key, n in cases.items()}
    expected = {(path, engine): n for path, n in names.items() for engine in matrix}
    seen = set()
    titles = defaultdict(set)
    outcomes = defaultdict(Counter)
    require(not report['stats']['unexpected'] and not report['stats']['flaky'], name + ' has failures or flakes')
    for spec in report['specs']:
        path = Path(spec['path']).relative_to(ROOT / 'tests').as_posix()
        key = (path, spec['browser'])
        identity = (*key, spec['title'])
        require(key in expected and identity not in seen, 'Unknown or duplicate case ' + str(identity))
        seen.add(identity)
        titles[key].add(spec['title'])
        require(len(spec['attempts']) == 1, 'Expected one attempt for ' + str(identity))
        status = spec['attempts'][0]['status']
        require(status in ('passed', 'skipped', 'expectedFailure'), 'Unexpected status in ' + path)
        require(spec['outcome'] == ('skipped' if status == 'skipped' else 'expected'),
                'Unexpected outcome for ' + str(identity))
        outcomes[key][status] += 1
    require({k:sum(c.values()) for k,c in outcomes.items()} == expected, name + ' does not match the complete suite')
    results = {}
    totals = Counter()
    for path in names:
        require(all(titles[path, engine] == titles[path, matrix[0]] for engine in matrix),
                'Different test titles across projects in ' + path)
        counts = sum((outcomes[path, engine] for engine in matrix), Counter())
        require(counts['passed'] > 0, 'No passing test in ' + path)
        results[path] = {'suite': name, 'cases': names[path], **counts}
        totals.update(counts)
    require(report['stats']['expected'] == totals['passed'] + totals['expectedFailure'] and
            report['stats'].get('skipped', 0) == totals['skipped'], name + ' summary disagrees with cases')
    return results, {'files':len(results), 'projects':list(matrix), **totals}


def build(discovery, paths, reports):
    require(discovery['phase'] == 'discovery' and discovery['executedTests'] == 0, 'Expected a discovery report')
    require(discovery['reference'] == REFERENCE and paths == set(discovery['results']), 'Inventory and discovery differ')
    files = {}
    totals = Counter()
    for path, entry in sorted(discovery['results'].items()):
        stage = entry['status']
        require(stage in ('listed','blocked','empty'), 'Unknown discovery status')
        totals[stage] += 1
        files[path] = {'discovery':stage}
        if stage == 'listed':
            totals['listedTests'] += entry['tests']
            files[path]['cases'] = entry['tests']
        elif stage == 'blocked':
            reason = entry['error']
            require(not any(x in reason for x in ('/Users/','/home/', 'file://')), 'Local path in discovery error')
            files[path]['reason'] = reason
    verified = {}
    suites = {}
    for name, (cases, browser, _) in SUITES.items():
        matrix = ['chromium','firefox','webkit'] if browser == 'all' else [browser]
        results, suites[name] = summarize(name, cases, matrix, reports[name])
        for path, entry in results.items():
            require(path not in verified, 'File counted twice: ' + path)
            require(files[path].get('cases') == entry['cases'], 'Case count differs from discovery: ' + path)
            verified[path] = entry
            files[path].update(entry)
    totals['verifiedFiles'] = len(verified)
    totals['listedWithoutCompleteRun'] = totals['listed'] - len(verified)
    return {'reference':REFERENCE, 'totalFiles':len(paths), 'counts':totals, 'suites':suites, 'files':files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('discovery', type=Path, help='JSON from ./pw discovery')
    for name in SUITES:
        parser.add_argument('--' + name, type=Path, required=True, help='Complete unfiltered JSON report')
    options = vars(parser.parse_args())
    git_revision = subprocess.check_output(['git', '-C', ROOT, 'rev-parse', 'HEAD'], text=True).strip()
    require(git_revision == REFERENCE, 'Unexpected reference revision')
    paths = {key[5:] for key in inventory(ROOT, {})['items'] if key.startswith('spec:')}
    reports = {name: json.loads(options[name.replace('-', '_')].read_text()) for name in SUITES}
    result = build(json.loads(options['discovery'].read_text()), paths, reports)
    print(json.dumps(result, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
