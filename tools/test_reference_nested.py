"""Integration check for ordinary runtime registration, separate from permission-locked discovery."""
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest

from gap_reference import verify_reference
from suite_discovery import ROOT, REFERENCE


class NestedFixtures(unittest.TestCase):
    def test_titles_match_pinned_discovery(self):
        files = json.loads(Path('evidence/test-files.json').read_text())['files']
        paths = sorted(p for p in files if p.startswith(('extension/', 'android/')) or
                       p == 'library/trace-viewer.spec.ts')
        verify_reference(ROOT, REFERENCE, paths)
        catalog = json.loads(subprocess.check_output(
            [sys.executable, 'tools/suite_discovery.py', '--titles'],
            input=json.dumps({'counts': {'suites': {}}, 'items': ['spec:' + p for p in paths]}).encode(),
            timeout=90))
        for path in paths:
            with self.subTest(path=path):
                expected = catalog['results'][path]['titles']
                self.assertEqual(len(expected), files[path]['cases'])
                result = subprocess.run(
                    ['node', 'client/spec-host.mjs', ROOT / 'tests' / path, 'list', '', 'chromium', '0'],
                    env=dict(os.environ, BLOOD_UPSTREAM_REFERENCE='1', BLOOD_UPSTREAM_URL='http://127.0.0.1'),
                    stdin=subprocess.DEVNULL, capture_output=True, timeout=30, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), expected)


if __name__ == '__main__':
    unittest.main()
