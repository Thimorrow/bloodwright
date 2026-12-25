"""Run whole upstream spec files unmodified against the local Blood fixture adapter."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import threading

root = Path('.reference/playwright/tests')
specs = [root / 'page' / f'locator-{name}.spec.ts' for name in ('list', 'evaluate', 'click')]


class Assets(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


with ThreadingHTTPServer(('127.0.0.1', 0), partial(Assets, directory=str(root / 'assets'))) as server:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = dict(os.environ, BLOOD_UPSTREAM_URL='http://127.0.0.1:' + str(server.server_port))
    try:
        with open('.reference/conformance.json', 'w') as f:
            run = subprocess.run(['./runner/runner', '--browser', 'all', '--json', *specs], env=env, stdout=f)
    finally:
        server.shutdown()
report = json.loads(Path('.reference/conformance.json').read_text())
if run.returncode or report['stats'] != {'expected': 33, 'unexpected': 0, 'flaky': 0}:
    raise SystemExit('Upstream locator checks failed or the number of cases changed')
