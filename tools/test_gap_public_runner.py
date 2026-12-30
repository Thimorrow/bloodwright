import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from public_runner import run_tree


class RunTreeTests(unittest.TestCase):
    def test_exit_code(self):
        self.assertEqual(run_tree([sys.executable, '-c', 'raise SystemExit(7)'], 10), 7)

    def test_timeout_kills_detached_grandchild(self):
        with tempfile.TemporaryDirectory() as temp:
            beat = Path(temp) / 'beat'
            worker = 'import sys, time\nwhile True: open(sys.argv[1], "a").write("x"); time.sleep(.05)'
            script = 'import subprocess, sys; subprocess.run([sys.executable, "-c", *sys.argv[1:]], start_new_session=True)'
            with self.assertRaises(subprocess.TimeoutExpired):
                run_tree([sys.executable, '-c', script, worker, str(beat)], 2)
            time.sleep(.3)
            size = beat.stat().st_size
            self.assertGreater(size, 0)
            time.sleep(.5)
            self.assertEqual(beat.stat().st_size, size)


if __name__ == '__main__':
    unittest.main()
