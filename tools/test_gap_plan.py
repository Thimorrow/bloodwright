import unittest

if __package__:
    from .gap_plan import plan
else:
    from gap_plan import plan


def group(suite, *paths):
    return {'suite': suite, 'candidates': list(paths)}


class GapPlanTest(unittest.TestCase):
    def test_balance_and_deduplicate(self):
        a, b, c, d = ('library/a.spec.ts', 'library/sub/b.spec.ts',
                      'mcp/c.spec.ts', 'playwright-test/d.spec.ts')
        groups = [group('library', b, a, b), group('mcp', c),
                  group('playwright-test', d), group('page', 'page/x.spec.ts')]
        evidence = {'files': {a: {'cases': 2}, b: {'cases': 5},
                              c: {'cases': 3}, d: {'cases': 2}}}
        for order in (groups, groups[::-1]):
            self.assertEqual(plan({'suites': order}, evidence, 2), [[b, d], [c, a]])

    def test_defaults_and_empty_shards(self):
        a, b = 'mcp/a.spec.ts', 'mcp/b.spec.ts'
        gaps = {'suites': [group('mcp', b, a)]}
        evidence = {'files': {a: {'cases': 0}}}
        self.assertEqual(plan(gaps, evidence), [[a, b]])
        self.assertEqual(plan(gaps, evidence, 3), [[a], [b], []])
        self.assertEqual(plan({'suites': []}, {}), [[]])

    def test_invalid_paths(self):
        for path in ('/mcp/a.spec.ts', 'library/a.spec.ts', 'mcp/../a.spec.ts',
                     'mcp//a.spec.ts', r'mcp/a\b.spec.ts', 'mcp/a.ts', None):
            with self.subTest(path=path), self.assertRaises(ValueError):
                plan({'suites': [group('mcp', path)]}, {})

    def test_invalid_shards(self):
        for count in (0, -1, True, 1.5):
            with self.subTest(count=count), self.assertRaises(ValueError):
                plan({'suites': []}, {}, count)


if __name__ == '__main__':
    unittest.main()
