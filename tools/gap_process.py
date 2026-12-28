"""Run a conformance command with a wall-clock limit."""
import os
from pathlib import Path
import signal
import subprocess
import time


def run_bounded(command: list[str], seconds: int, log: Path, stop=None) -> int:
    """Stream both output channels to log and return 124 on timeout."""
    with log.open('wb') as output:
        child = subprocess.Popen(command, stdout=output, stderr=subprocess.STDOUT,
                                 start_new_session=os.name == 'posix')
        try:
            deadline = time.monotonic() + seconds
            while True:
                left = deadline - time.monotonic()
                if left <= 0 or (stop and stop.is_set()):
                    raise subprocess.TimeoutExpired(command, seconds)
                try:
                    return child.wait(timeout=min(left, 0.5) if stop else left)
                except subprocess.TimeoutExpired:
                    continue
        except (subprocess.TimeoutExpired, KeyboardInterrupt) as error:
            try:
                if os.name == 'posix':
                    os.killpg(child.pid, signal.SIGKILL)
                else:
                    child.kill()
            except ProcessLookupError:
                pass
            child.wait()
            if isinstance(error, KeyboardInterrupt):
                raise
            return 124
