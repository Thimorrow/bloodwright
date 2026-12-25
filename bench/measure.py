"""Alternate implementations on the same Chromium binary. Run from the project root."""
import json
import os
import statistics
import subprocess
import sys
import time
from pathlib import Path

os.chdir(Path(__file__).resolve().parents[1])
env = os.environ.copy()
env.pop("BENCH_WARM", None)
env.pop("SERIES_MODE", None)
env.pop("BENCH_IN_PLACE", None)
env.pop("SCREENSHOT", None)
env.pop("BLOOD_FAST_FRAMES", None)
if not Path(env.get("CHROMIUM", "")).is_file():
    raise SystemExit("Set CHROMIUM to the headless shell executable")
commands = {"blood": ["./form-test"], "playwright": ["node", "bench/reference.mjs"]}


in_place = sys.argv[1:] == ["in-place"]
if in_place:
    env["BENCH_IN_PLACE"] = "1"


def measure(command, mode):
    warm = mode != "fresh"
    settings = dict(env, BENCH_WARM="1") if warm else env
    if mode == "fast_frames":
        settings["BLOOD_FAST_FRAMES"] = "1"
    started = time.perf_counter_ns()
    output = subprocess.check_output(command, env=settings, timeout=30, text=True)
    elapsed = time.perf_counter_ns() - started
    if warm:
        times = json.loads(output)
        assert len(times) == 10
        return [n / 1e6 for n in times]
    assert output.strip() == "ok"
    return [elapsed / 1e6]


results = {"chromium": subprocess.check_output([env["CHROMIUM"], "--version"], text=True).strip()}
for name, cmd in commands.items():
    measure(cmd, "fresh")
modes = [("reused", 6), ("fast_frames", 6)]
if not in_place:
    modes.insert(0, ("fresh", 12))
for mode, count in modes:
    samples = results[mode] = {key: [] for key in commands}
    for i in range(count):
        for key in (reversed(commands) if i % 2 else commands):
            samples[key].extend(measure(commands[key], mode))
    for key, times in samples.items():
        p95 = sorted(times)[(95 * len(times) - 1) // 100]
        print(f"{mode} {key}: median {statistics.median(times):.1f} ms, p95 {p95:.1f} ms, n={len(times)}", flush=True)
output = Path("bench/in-place.json" if in_place else "bench/results.json")
output.write_text(json.dumps(results, indent=2) + "\n")
