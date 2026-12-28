import copy
import unittest

from gap_result import inspect_report

PATH = 'library/foo.spec.ts'


def case(title, *statuses, outcome='expected', **fields):
    attempts = [{'retry':i, 'status':s, 'duration':1, 'exitCode':None} for i, s in enumerate(statuses)]
    attempts[0].update(fields)
    return {'path':'.reference/playwright/tests/' + PATH, 'title':title, 'browser':'firefox',
            'outcome':outcome, 'attempts':attempts}


def report(*specs):
    stats = {'expected':0, 'unexpected':0, 'flaky':0}
    for spec in specs:
        stats[spec['outcome']] = stats.get(spec['outcome'], 0) + 1
    return {'stats':stats, 'specs':list(specs)}


class GapResultTest(unittest.TestCase):
    def check(self, status, data, cases=None, code=0):
        cases = len(data['specs']) if cases is None else cases
        result = inspect_report(data, PATH, 'firefox', cases, code)
        self.assertEqual(result['status'], status, result)
        self.assertEqual(result['errors'] == [], status == 'passed')
        return result

    def test_complete_pass(self):
        data = report(case('a','passed'), case('b','skipped',outcome='skipped'), case('c','expectedFailure'))
        self.assertEqual(self.check('passed', data)['counts'], {'passed':1, 'skipped':1, 'expectedFailure':1})
        data['specs'][0]['path'] = '/work/tests/' + PATH
        self.check('passed', data)

    def test_failures_keep_raw_errors(self):
        data = report(case('a','passed'), case('b','failed',outcome='unexpected',error='Test failed',stderr='boom\n'))
        result = self.check('failed', data, code=1)
        self.assertEqual(result['errors'], ['Test failed', 'boom\n'])
        self.assertEqual(result['counts'], {'passed':1, 'failed':1})
        for status in ('timedOut', 'unexpectedPass'):
            self.check('failed', report(case('a',status,outcome='unexpected',error='x')), code=1)

    def test_retries_never_pass(self):
        flaky = report(case('a','failed','passed',outcome='flaky',error='first'))
        for code in (0, 1):
            result = self.check('failed', flaky, code=code)
            self.assertEqual(result['counts'], {'failed':1, 'passed':1})
        self.check('failed', report(case('a','failed','skipped',outcome='skipped',error='x'), case('b','passed')))
        self.check('incomplete', report(case('a','passed','passed')))

    def test_missing_extra_and_duplicate_cases(self):
        a, b = case('a','passed'), case('b','passed')
        self.check('incomplete', report(a), cases=2)
        self.check('incomplete', report(a, b), cases=1)
        self.check('incomplete', report(a, a), cases=2)
        self.check('incomplete', report(), cases=0)
        self.check('incomplete', report(case('a','failed',outcome='unexpected',error='x')), cases=2, code=1)

    def test_wrong_file_browser_or_discovery_error(self):
        for key, value in (('path', '.reference/playwright/tests/page/foo.spec.ts'),
                           ('path', '.reference/playwright/tests/other-' + PATH), ('browser', 'webkit')):
            self.check('incomplete', report(dict(case('a','passed'), **{key:value})))
        broken = dict(case('discovery','failed',outcome='unexpected',error='Discovery failed: x'), browser='')
        self.assertIn('Discovery failed: x', self.check('incomplete', report(broken), code=1)['errors'])

    def test_only_skips(self):
        self.check('incomplete', report(case('a','skipped',outcome='skipped')))

    def test_exit_code(self):
        for code in (1, 2, -9, None, False):
            self.check('incomplete', report(case('a','passed')), code=code)
        failed = report(case('a','failed',outcome='unexpected',error='x'))
        for code in (0, 2, -9):
            self.check('incomplete', failed, code=code)

    def test_inconsistent_totals_and_outcomes(self):
        for key, value in (('expected', 2), ('unexpected', 1), ('flaky', None), ('skipped', 1), ('expected', True)):
            data = report(case('a','passed'))
            data['stats'][key] = value
            self.check('incomplete', data)
        self.check('incomplete', report(case('a','failed'), case('b','passed')))
        self.check('incomplete', report(case('a','passed',outcome='unexpected')), code=1)

    def test_malformed_reports_do_not_raise(self):
        for data in (None, [], {}, 'x', {'stats':{}, 'specs':{}}, {'stats':[], 'specs':[]}, {'specs':[]}):
            self.assertEqual(inspect_report(data, PATH, 'firefox', 1, 0)['status'], 'incomplete')
        good = report(case('a','passed'))
        for key, value in (('path', None), ('title', 1), ('browser', []), ('outcome', {}), ('attempts', []),
                           ('attempts', None), ('attempts', [None]), ('attempts', [{'retry':0}]),
                           ('attempts', [{'retry':1, 'status':'passed'}]), ('attempts', [{'retry':0, 'status':[]}]),
                           ('attempts', [{'retry':0, 'status':'new'}]),
                           ('attempts', [{'retry':0, 'status':'failed', 'error':1}])):
            data = copy.deepcopy(good)
            data['specs'][0][key] = value
            self.check('incomplete', data)
        self.check('incomplete', {'stats':good['stats'], 'specs':[None]})


if __name__ == '__main__':
    unittest.main()
