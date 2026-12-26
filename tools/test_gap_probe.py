import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import gap_probe as probe


class ProbeTest(unittest.TestCase):
    def test_build_once_and_retry_only_matching_files(self):
        a, b = 'library/a.spec.ts', 'mcp/b.spec.ts'
        gaps = {'suites': [{'suite': p.split('/')[0], 'candidates': [p]} for p in (a, b)]}
        evidence = {'files': {p: {'cases': 1} for p in (a, b)}, 'reference': 'a' * 40}

        def run(command, seconds, log, stop):
            name = command[command.index('--report') + 1]
            engine = command[command.index('--browser') + 1]
            path = command[-1]
            failed = path == a
            outcome = 'unexpected' if failed else 'expected'
            attempt = {'status': 'failed' if failed else 'passed', 'retry': 0}
            if failed:
                attempt['error'] = 'TypeError: page.foo is not a function'
            spec = dict(title='example', browser=engine, path='tests/' + path,
                        outcome=outcome, attempts=[attempt])
            log.with_suffix('.json').write_text(json.dumps({
                'stats': dict(expected=int(not failed), unexpected=int(failed), flaky=0), 'specs': [spec]}))
            return int(failed)

        with tempfile.TemporaryDirectory() as folder, patch.object(probe, 'ROOT', Path(folder)), \
                patch.object(probe.subprocess, 'check_output', return_value=json.dumps(gaps)), \
                patch.object(probe.subprocess, 'run') as build, patch.object(probe, 'verify_reference'), \
                patch.object(probe, 'run_bounded', side_effect=run), patch('builtins.print'), \
                patch('sys.argv', ['probe', '--run', '--browser', 'all', '--jobs', '2']):
            original = Path.read_text
            with patch.object(Path, 'read_text', lambda p: json.dumps(evidence)
                              if p.name == 'test-files.json' else original(p)):
                self.assertEqual(probe.main(), 1)
            build.assert_called_once_with(['./pw', 'build'], check=True)
            report = next(Path(folder).glob('probe-????????????.json'))
            data = json.loads(report.read_text())
            self.assertTrue(data['complete'])
            self.assertEqual(data['totals'], {'passed': 1, 'failed': 3})
            self.assertEqual(data['blockers'], [{'key': 'method: page.foo', 'files': [a]}])
            matches = probe.affected(data, 1, evidence['reference'])
            self.assertEqual(matches[a], {'chromium', 'firefox', 'webkit'})
            args = type('Args', (), dict(files=[], blocker=matches, shard='1/1'))
            self.assertEqual(probe.select(gaps, evidence, args), [a])

    def test_timeout_and_missing_report_never_pass(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(probe, 'ROOT', Path(folder)):
            for code in (0, 124):
                row = probe.read_result('missing', 'library/a.spec.ts', 'chromium', 1, code)
                self.assertEqual(row['status'], 'incomplete')
                self.assertTrue(row['errors'])
