import os
import signal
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
            marker = Path(temp) / 'pid'
            worker = 'import os, sys, time; open(sys.argv[1], "w").write(str(os.getpid())); time.sleep(60)'
            script = 'import subprocess, sys; subprocess.run([sys.executable, "-c", *sys.argv[1:]], start_new_session=True)'
            def alive(pid):
                state = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True, check=False)
                self.assertIn(state.returncode, (0, 1))
                return bool(state.stdout.strip()) and not state.stdout.strip().startswith('Z')

            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    run_tree([sys.executable, '-c', script, worker, str(marker)], 2)
                pid = int(marker.read_text())
                deadline = time.monotonic() + 2
                while alive(pid) and time.monotonic() < deadline:
                    time.sleep(.05)
                self.assertFalse(alive(pid))
            finally:
                if marker.exists() and marker.stat().st_size:
                    pid = int(marker.read_text())
                    if alive(pid):
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass


if __name__ == '__main__':
    unittest.main()
