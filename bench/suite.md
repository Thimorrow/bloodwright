# Chromium suite benchmark

This development benchmark runs [six packing list tests](workflows.spec.ts) from the same file with Blood and Microsoft Playwright Test. Each test starts with a fresh page and context. The form, keyboard input, checkboxes, filtering and removal use inline HTML and synchronous DOM updates. There is no server, network fixture or artificial delay.

From the repository root, use the [project prerequisites](../README.md) and a Blood runner that supports `--workers`. Build once before measuring.

```sh
npm ci --prefix bench --ignore-scripts --no-fund --no-audit
./pw build
export CHROMIUM=/absolute/path/to/chrome-headless-shell
python3 bench/suite.py --rounds 1
python3 bench/suite.py
```

If you already ran `./pw install`, use `. ./tools/engines.sh` to select the installed shell instead of exporting a path manually. Both runners use that executable with the Chromium sandbox enabled. The script checks the local `@playwright/test` version against the pin in [package.json](package.json).

One smoke round runs Blood with separate processes, Blood with `--reuse-browser` and Playwright with one worker each, then with two workers each. The native worker pool groups contiguous titles by file and engine in reuse mode. The default six rounds reverse the order every other round. Each invocation runs alone with retries disabled. Playwright uses `fullyParallel: true` at both worker counts so it can distribute tests from one file. The script checks the worker indices in its report.

Each sample measures wall time from launching the runner through process exit, including discovery, browser startup, test execution, reporting and teardown. Installation, builds, configuration and report validation are outside the timer. The runners keep their own browser lifecycles. These timings describe the whole suite on this machine.

The script writes JSON to stdout with versions, titles, samples and median milliseconds per configuration. It stops on a nonzero exit, an invalid report, or anything other than one first-attempt pass for every expected title. Playwright configuration and output live in a temporary directory.
