from pathlib import Path
import tempfile
import unittest

from parity_matrix import DOM, FILES, SUITES, cached_reference, shard
from parity_scope import DECISIONS
from parity_report import blood_rows, compare, first_blocker, unique


class ParityTests(unittest.TestCase):
    def test_shards_are_complete_disjoint_and_stable(self):
        parts = [shard(DOM, f'{n}/4') for n in range(1, 5)]
        self.assertEqual(sorted(sum(parts, [])), sorted(DOM))
        self.assertEqual(shard(DOM[::-1], '2/4'), parts[1])
        for bad in ['0/2', '2/1', '1/11']:
            with self.assertRaises(ValueError):
                shard(DOM, bad)

    def test_review_is_separate_from_execution(self):
        self.assertEqual(len(set(FILES)), len(FILES))
        self.assertTrue(set(FILES).isdisjoint(DECISIONS))
        for suite in SUITES.values():
            count = min(len(suite), 3)
            pieces = [shard(suite, f'{n}/{count}') for n in range(1, count + 1)]
            self.assertEqual(sorted(sum(pieces, [])), sorted(suite))

    def test_no_result_is_not_a_skip(self):
        with tempfile.TemporaryDirectory() as temp:
            keys = [(DOM[0], str(i), 'chromium') for i in range(6)]
            pw = {k: (s, 'id') for k, s in zip(keys, ['pass','skip','pass','fail','pass','skip'])}
            bw = {k: (s, '') for k, s in zip(keys, ['pass','skip','skip','fail','unsupported'])}
            result = compare(Path(temp), bw, pw, set(keys))
            self.assertEqual(result['counts'], {'matching-pass':1, 'matching-skip':1, 'difference':2,
                                                'reference-failure':1, 'infra':1})
            with self.assertRaises(ValueError):
                unique([(keys[0], 'pass'), (keys[0], 'pass')])

    def test_refuse_unusable_cache(self):
        with tempfile.TemporaryDirectory() as temp:
            cache = Path(temp)
            (cache / 'inputs.json').write_text('{"workers": 1}')
            self.assertIsNone(cached_reference(cache, {'workers':2}, 'chromium', set()))
            (cache / 'chromium-pw.json').write_text('{"errors": [], "suites": []}')
            (cache / 'chromium-pw.exit').write_text('0')
            self.assertIsNone(cached_reference(cache, {'workers':1}, 'chromium', {(DOM[0], 'case', 'chromium')}))

    def test_reporter_rejection_and_assertion_are_distinct(self):
        message = 'Error: Unsupported inline option: globalSetup'
        self.assertEqual(first_blocker(message), 'unsupported: globalSetup')
        self.assertFalse(first_blocker('AssertionError: received ' + message).startswith('unsupported:'))

    def test_infrastructure_and_missing_methods(self):
        errors = ['Error: listen EADDRINUSE: address already in use ::1:52051',
                  "TypeError: Cannot read properties of undefined (reading 'selector')"]
        rows = unique(blood_rows({'specs':[
            {'path':'.reference/playwright/tests/' + DOM[0], 'title':str(n), 'browser':'webkit',
             'attempts':[{'status':'failed','retry':0,'stderr':err}]} for n, err in enumerate(errors)
        ]}))
        self.assertEqual([status for status, _ in rows.values()], ['infra', 'unsupported'])


if __name__ == '__main__':
    unittest.main()
