import copy
import contextlib
import io
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import conformance
import suite_evidence as evidence


def case(name, engine, status='passed'):
    return {'path':'.reference/playwright/tests/page/example.spec.ts', 'browser':engine,
            'title':name, 'outcome':'skipped' if status == 'skipped' else 'expected', 'attempts':[{'status':status}]}


class EvidenceTest(unittest.TestCase):
    def setUp(self):
        self.report = {'stats':{'unexpected':0, 'flaky':0, 'expected':3, 'skipped':1},
                       'specs':[case('first','firefox'), case('second','firefox','skipped'),
                                case('first','webkit'), case('second','webkit','expectedFailure')]}

    def summary(self):
        return evidence.summarize('example', {'example':2}, ['firefox','webkit'], self.report)

    def test_exceptions_are_separate_from_passes(self):
        files, totals = self.summary()
        self.assertEqual(totals, {'files':1, 'passed':2, 'skipped':1, 'expectedFailure':1,
                                  'projects':['firefox','webkit']})
        self.assertEqual(files['page/example.spec.ts']['cases'], 2)

    def test_no_missing_or_duplicate_case_can_replace_another(self):
        original = self.report['specs'].copy()
        for cases in (original[:-1], [original[0]] * 2 + original[2:], original + [original[1]]):
            self.report['specs'] = cases
            with self.assertRaises(ValueError):
                self.summary()

    def test_equal_counts_do_not_hide_different_cases_or_bad_totals(self):
        self.report['specs'][-1]['title'] = 'another'
        with self.assertRaisesRegex(ValueError, 'Different test titles'):
            self.summary()
        self.report['specs'][-1]['title'] = 'second'
        self.report['stats']['expected'] += 1
        with self.assertRaisesRegex(ValueError, 'summary disagrees'):
            self.summary()

    def test_no_retries_skipped_only_or_failed_run(self):
        original = copy.deepcopy(self.report)
        for key in ('flaky','unexpected'):
            self.report = copy.deepcopy(original)
            self.report['stats'][key] = 1
            with self.assertRaises(ValueError):
                self.summary()
        self.report = copy.deepcopy(original)
        self.report['specs'][0]['attempts'].insert(0, {'status':'failed'})
        with self.assertRaises(ValueError):
            self.summary()
        self.report = original
        for spec in self.report['specs']:
            spec['attempts'][0]['status'] = 'skipped'
        with self.assertRaises(ValueError):
            self.summary()

    def test_listed_files_never_count_as_executed(self):
        listing = {'reference':evidence.REFERENCE, 'phase':'discovery', 'executedTests':0,
                   'results':{'page/example.spec.ts':{'status':'listed','tests':2},
                              'library/other.spec.ts':{'status':'listed','tests':10},
                              'mcp/failed.spec.ts':{'status':'blocked','error':'Missing import'}}}
        self.report['specs'] = self.report['specs'][:2]
        self.report['stats']['expected'] = 1
        with patch.object(evidence, 'SUITES', {'example':({'example':2},'firefox',15000)}):
            result = evidence.build(listing, set(listing['results']), {'example':self.report})
            self.assertEqual(result['counts']['verifiedFiles'], 1)
            self.assertEqual(result['counts']['listedWithoutCompleteRun'], 1)
            self.assertEqual(result['counts']['listedTests'], 12)
            self.assertNotIn('passed', result['files']['mcp/failed.spec.ts'])
            self.assertNotIn('passed', result['files']['library/other.spec.ts'])
            listing['results']['page/example.spec.ts']['tests'] += 1
            with self.assertRaises(ValueError):
                evidence.build(listing, set(listing['results']), {'example':self.report})


class SuiteCommandTest(unittest.TestCase):
    def test_group_failure_retains_reports_without_publishing_a_summary(self):
        calls = []

        def run(command, **kwargs):
            calls.append(command)
            return SimpleNamespace(returncode=int('--runner-suite' in command))

        with tempfile.TemporaryDirectory() as root, contextlib.ExitStack() as cleanup:
            cleanup.callback(os.chdir, Path.cwd())
            os.chdir(root)
            Path('.reference').mkdir()
            Path('.reference/inventory.json').write_text('{}')
            lock = Path('tools/reference-deps/node_modules/.package-lock.json')
            lock.parent.mkdir(parents=True)
            lock.touch()
            with patch.object(conformance.subprocess, 'run', run):
                with self.assertRaisesRegex(SystemExit, 'runner-suite'):
                    conformance.all_suites('checks', 4)
            self.assertFalse(Path('.reference/checks.json').exists())
            self.assertEqual(len(calls), 1 + len(conformance.SUITES))
            for name in conformance.SUITES:
                command, = [c for c in calls if '--' + name in c]
                self.assertEqual(command[-1], 'checks-' + name)
                self.assertEqual(command[command.index('--workers') + 1], '3' if name == 'extended' else '1')
            with patch.object(conformance.subprocess, 'run', return_value=SimpleNamespace(returncode=0)), \
                    patch.object(conformance.subprocess, 'check_output', return_value=b'{"counts":{"listed":1}}'), \
                    contextlib.redirect_stdout(io.StringIO()):
                conformance.all_suites('checks', 1)
            with self.assertRaisesRegex(SystemExit, 'already exists'):
                conformance.all_suites('checks', 1)


if __name__ == '__main__':
    unittest.main()
