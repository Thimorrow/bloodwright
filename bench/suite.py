"""Time the same isolated Chromium suite with Blood and Playwright Test."""
import argparse
import json
import os
from pathlib import Path
import statistics
import subprocess
import tempfile
import time

BENCH = Path(__file__).resolve().parent
ROOT = BENCH.parent
SPEC = BENCH / "workflows.spec.ts"
PLAYWRIGHT = BENCH / "node_modules/@playwright/test"
TITLES = {
    "add an item and reset the form",
    "reject blank item names",
    "append a trimmed item with Enter",
    "pack and unpack an item",
    "hide and restore packed items",
    "remove a packed item",
}


def check_report(report, runner, workers):
    stats = report["stats"]
    if stats["expected"] != len(TITLES) or stats["unexpected"] or stats["flaky"]:
        raise ValueError(f"Unexpected totals: {stats}")

    parallel_indices = set()
    if runner != "playwright":
        specs = report["specs"]
    else:
        config = report["config"]
        project, = config["projects"]
        if config["workers"] != workers or not config["fullyParallel"] or project["retries"]:
            raise ValueError("Unexpected Playwright worker or retry configuration")
        if report["errors"] or stats["skipped"]:
            raise ValueError(f"Playwright errors or skips: {report['errors']}, {stats}")
        suite, = report["suites"]
        if suite["file"] != SPEC.name or suite.get("suites"):
            raise ValueError("Expected one flat suite from workflows.spec.ts")
        specs = suite["specs"]

    titles = [spec["title"] for spec in specs]
    if len(titles) != len(TITLES) or set(titles) != TITLES:
        raise ValueError(f"Unexpected test titles: {titles}")
    for spec in specs:
        if runner != "playwright":
            ok = (spec["path"] == str(SPEC) and spec["browser"] == "chromium"
                  and spec["outcome"] == "expected")
            attempts = spec["attempts"]
        else:
            test, = spec["tests"]
            ok = spec["ok"] and test["expectedStatus"] == "passed" and test["status"] == "expected"
            attempts = test["results"]
        attempt, = attempts
        if not ok or attempt["retry"] != 0 or attempt["status"] != "passed":
            raise ValueError(f"Expected one passing attempt: {spec}")
        if runner == "playwright":
            parallel_indices.add(attempt["parallelIndex"])
    if runner == "playwright" and parallel_indices != set(range(workers)):
        raise ValueError(f"Expected {workers} Playwright workers, saw indices {parallel_indices}")


def measure(runner, workers, config, env):
    options = ["--workers", str(workers), "--retries", "0"]
    if runner == "blood_reuse":
        options.append("--reuse-browser")
    if runner != "playwright":
        command = ["./runner/runner", "--json", *options, "--browser", "chromium", str(SPEC)]
    else:
        command = ["node", str(PLAYWRIGHT / "cli.js"), "test", "--config", str(config), *options]
    start = time.perf_counter_ns()
    result = subprocess.run(command, cwd=ROOT, env=env, text=True, capture_output=True, timeout=240)
    elapsed_ms = (time.perf_counter_ns() - start) / 1e6
    try:
        result.check_returncode()
        check_report(json.loads(result.stdout), runner, workers)
    except (subprocess.CalledProcessError, KeyError, TypeError, ValueError) as error:
        raise SystemExit(f"{runner} ({workers} workers): {error}\n{result.stderr}\n{result.stdout}") from error
    return elapsed_ms


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, default=6, help="samples per configuration (default: 6)")
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be positive")

    chromium = Path(os.environ.get("CHROMIUM", "")).expanduser().resolve()
    if not chromium.is_file() or not os.access(chromium, os.X_OK):
        parser.error("Set CHROMIUM to a Chromium executable")
    for executable in (ROOT / "runner/runner", ROOT / "form-test"):
        if not executable.is_file() or not os.access(executable, os.X_OK):
            parser.error(f"Missing {executable}. Run ./pw build first")
    pinned = json.loads((BENCH / "package.json").read_text())["devDependencies"]["@playwright/test"]
    manifest = PLAYWRIGHT / "package.json"
    installed = json.loads(manifest.read_text())["version"] if manifest.is_file() else None
    if installed != pinned or not (PLAYWRIGHT / "cli.js").is_file():
        parser.error(f"Install @playwright/test {pinned} with npm ci --prefix bench --ignore-scripts")

    # Avoid inherited driver, frame timing, remote browser, context reuse and reporter overrides.
    overrides = ("BLOOD_", "PW_", "PLAYWRIGHT_", "PWDEBUG")
    env = {k: v for k, v in os.environ.items() if not k.startswith(overrides)}
    env["CHROMIUM"] = str(chromium)
    results = {
        "chromium": subprocess.check_output([str(chromium), "--version"], env=env, text=True).strip(),
        "executable": chromium.name,
        "node": subprocess.check_output(["node", "--version"], env=env, text=True).strip(),
        "playwright": pinned,
        "titles": sorted(TITLES),
        "rounds": args.rounds,
        "results": [],
    }
    samples = {(runner, workers): [] for workers in (1, 2) for runner in ("blood", "blood_reuse", "playwright")}
    with tempfile.TemporaryDirectory(prefix="blood-suite-") as directory:
        config = Path(directory) / "playwright.config.mjs"
        settings = {
            "testDir": str(BENCH),
            "testMatch": SPEC.name,
            "outputDir": str(config.parent / "results"),
            "reporter": "json",
            "fullyParallel": True,
            "use": {
                "browserName": "chromium",
                "viewport": None,
                "launchOptions": {"executablePath": str(chromium), "chromiumSandbox": True},
            },
        }
        config.write_text("export default " + json.dumps(settings) + "\n")
        for i in range(args.rounds):
            for runner, workers in (reversed(samples) if i % 2 else samples):
                samples[runner, workers].append(measure(runner, workers, config, env))

    for (runner, workers), times in samples.items():
        results["results"].append({
            "runner": runner,
            "workers": workers,
            "median_ms": statistics.median(times),
            "samples_ms": times,
        })
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
