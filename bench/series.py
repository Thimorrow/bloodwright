"""Time ten submissions per sample. Keep real, simulated and immediate work separate."""
import itertools
import math
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile

os.chdir(Path(__file__).resolve().parents[1])
env = dict(os.environ, BLOOD_FAST_FRAMES="1", BLOOD_ENGINE="chromium", BLOOD_DRIVER_MODE="0")
commands = {"blood": ["./form-test"], "direct_ts": ["node", "bench/direct.ts"], "playwright": ["node", "bench/series.mjs"]}
source = Path("bench/fixture.html").resolve()
fixture = source.read_text()
delayed = "setTimeout(() => { document.querySelector('output').textContent = 'Hallo ' + name }, 30)"
if fixture.count(delayed) != 1:
    raise RuntimeError("The timer in the reference fixture changed")
results = {
    "chromium": subprocess.check_output([env["CHROMIUM"], "--version"], text=True).strip(),
    "submissions_per_sample": 10,
    "unit": "ms",
}
with tempfile.TemporaryDirectory() as tmp:
    instant = Path(tmp, "instant.html")
    instant.write_text(fixture.replace(delayed, "document.querySelector('output').textContent = 'Hallo ' + name"))
    for mode in ("serial", "pipeline", "instant", "virtual"):
        env["SERIES_MODE"] = mode
        env["SERIES_FILE"] = str(instant if mode == "instant" else source)
        samples = results[mode] = {key: [] for key in commands}
        for order in itertools.permutations(commands):
            for key in order:
                out = subprocess.check_output(commands[key], env=env, timeout=20, text=True)
                ns = json.loads(out)
                if len(ns) != 5 or any(t <= 0 for t in ns):
                    raise ValueError(f"Invalid timings for {mode} {key}")
                samples[key].extend(t / 1e6 for t in ns)
        for key, times in samples.items():
            p95 = sorted(times)[math.ceil(len(times) * .95) - 1]
            print(f"{mode} {key}: median {statistics.median(times):.2f} ms, p95 {p95:.2f} ms", flush=True)
Path("bench/series.json").write_text(json.dumps(results, indent=2) + "\n")
