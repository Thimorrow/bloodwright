# Playwright in Blood

An experimental browser driver and test runner written in [Blood](https://github.com/anomalyco/blood) for AI agents and TypeScript test suites. Use one browser across many actions, keep state in isolated contexts, and run tests on Chromium, Firefox, and WebKit.

[![CI](https://github.com/Thimorrow/playwright-blood/actions/workflows/ci.yml/badge.svg)](https://github.com/Thimorrow/playwright-blood/actions/workflows/ci.yml)

[Deutsch](README.de.md) · [Compatibility](PORT.md) · [Benchmarks](bench/README.md) · [License](LICENSE)

This independent project targets [Playwright 1.66.1](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Compatibility is partial. Microsoft does not maintain this project.

This repository is currently private. The source is licensed under Apache-2.0. Cloning requires repository access.

## Quick start

Start with Blood 0.0.23, Node 25.9.0, npm and Python 3 on Apple Silicon macOS. The driver uses POSIX pipes. The browser builds come from Playwright.

```sh
git clone https://github.com/Thimorrow/playwright-blood.git
cd playwright-blood
./pw install
./pw test --browser all --workers 2 --reuse-browser examples/guest.spec.ts
```

### For agents

Use `./pw mcp chromium` as an MCP stdio server with one `browser_step` tool. For direct JSON lines, use `./pw agent chromium`. Keep the session open, address elements by reference and request only changes since the last observation. Send ordered actions and checks in one call. See [the agent protocol](AGENT-PROTOCOL.md) for a complete example and safety limits.

### For test suites

Use `--workers 1` through `--workers 16` to limit parallel work. Add `--reuse-browser` to share a browser and JS module within each file, engine and worker. Browser contexts are fresh for each test. A failed worker is discarded before retrying. Leave reuse off if tests require fresh JS module state. See [the runner guide](runner/README.md).

[The example](examples/guest.spec.ts) imports `test` and `expect` from `@playwright/test`. The test host redirects that import inside the child process. Node runs the TypeScript callbacks. Blood schedules attempts, manages browser processes and speaks the browser protocols. DOM queries run in the page.

```ts
import { test, expect } from '@playwright/test';

test('save a guest', async ({ page }) => {
  await page.setContent('<label>Name <input></label>');
  const name = page.getByLabel('Name');
  await name.fill('Sam');
  await expect(name).toHaveValue('Sam');
});
```

Only run trusted tests. Importing a test module executes its top-level code, including during discovery.

## Check the implementation

| Command | What it does |
| --- | --- |
| `./pw bench agent` | Measure startup, action latency, response size and sampled memory |
| `./pw bench suite` | Compare the same six tests with one and two workers |
| `./pw build` | Compile the driver and runner |
| `./run.sh` | Run a local Chromium form using Blood without Node |
| `./pw verify` | Run tests, type checks, and compare the example with upstream |
| `./pw conformance` | Run three unmodified upstream locator spec files using local fixtures |
| `./pw inventory` | Compare the maintained API inventory with the pinned upstream tree |
| `./run.sh series` | Compare ten submissions in Blood, direct TypeScript and Playwright |

The conformance run covers [11 cases on each of three engines](evidence/locators.json). This is a small part of the upstream suite. The [status file](tools/status.json) marks partial implementations explicitly. Full protocol compatibility, tracing, recorder, and many browser APIs remain open.

## Performance

The [six-test packing list suite](bench/workflows.spec.ts) produced these local medians in milliseconds on Apple Silicon, including startup, discovery, test execution and teardown. Each cell has six runs on the same Chromium executable. Both runners used fresh contexts. The default Blood mode starts a new process per test. Browser reuse is optional.

| Workers | Blood, separate processes | Blood, browser reuse | Playwright 1.66.1 |
| --- | ---: | ---: | ---: |
| 1 | 1,665 | 707 | 1,085 |
| 2 | 968 | 641 | 898 |

[Suite samples](evidence/suite.json) · [Reproduction steps](bench/suite.md) · [Agent samples](evidence/agent.json)

These small local tests measure a workflow. They do not establish a general language advantage or broad compatibility.

[Raw samples](bench/series.json) separate independently submitted operations from operations that must wait for the preceding result. Both paths verify every response. The direct TypeScript control uses the same browser protocol and DOM checks. Timing differences depend on the workflow, browser settings and implementation. See [the benchmark method](bench/README.md) before comparing numbers.


## Contributing

Start with [the roadmap](ROADMAP.md), [contribution guide](CONTRIBUTING.md) and [repository instructions for coding agents](AGENTS.md). Use the [security policy](SECURITY.md) for sensitive reports.
