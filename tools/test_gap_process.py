import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from gap_process import run_bounded


class GapProcessTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.log = Path(temp.name) / 'run.log'

    def test_combined_log_literal_argument_and_exit_code(self):
        script = 'import sys; print(sys.argv[1]); print("error", file=sys.stderr); sys.exit(7)'
        command = [sys.executable, '-u', '-c', script, '$HOME *']
        self.assertEqual(run_bounded(command, 5, self.log), 7)
        self.assertEqual(self.log.read_text(), '$HOME *\nerror\n')

    @unittest.skipUnless(os.name == 'posix', 'requires POSIX process groups')
    def test_timeout_kills_grandchild(self):
        import fcntl

        # A lock held only by the grandchild is released even if it becomes a zombie.
        worker = """
import fcntl, sys, time
with open(sys.argv[1], 'a') as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    print('ready', flush=True)
    time.sleep(5)
"""
        script = 'import subprocess, sys; subprocess.run([sys.executable, "-c", *sys.argv[1:]])'
        command = [sys.executable, '-c', script, worker, str(self.log)]
        self.assertEqual(run_bounded(command, 1, self.log), 124)
        self.assertEqual(self.log.read_text(), 'ready\n')
        with self.log.open('a') as lock:
            deadline = time.monotonic() + 1
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        self.fail('grandchild still holds the lock')
                    time.sleep(0.01)

    def test_interrupt_reaps_child_and_propagates(self):
        wait = subprocess.Popen.wait
        children = []

        def interrupt(child, timeout=None):
            if not children:
                children.append(child)
                raise KeyboardInterrupt
            return wait(child, timeout=timeout)

        with patch.object(subprocess.Popen, 'wait', interrupt), self.assertRaises(KeyboardInterrupt):
            run_bounded([sys.executable, '-c', 'import time; time.sleep(5)'], 10, self.log)
        self.assertIsNotNone(children[0].returncode)
        self.assertNotEqual(children[0].returncode, 0)


if __name__ == '__main__':
    unittest.main()
