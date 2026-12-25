# Playwright in Blood

An experimental browser driver and test runner written in [Blood](https://github.com/anomalyco/blood) for AI agents and TypeScript test suites. Use one browser across many actions, keep state in isolated contexts, and run tests on Chromium, Firefox, and WebKit.

[Deutsch](README.de.md) · [Compatibility](PORT.md) · [Benchmarks](bench/README.md) · [License](LICENSE)

This independent project targets [Playwright 1.66.1](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Compatibility is partial. Microsoft does not maintain this project.

## Run a test

Start with Blood 0.0.23, Node 25.9.0, npm and Python 3 on Apple Silicon macOS. The driver uses POSIX pipes. The browser builds come from Playwright.

```sh
git clone https://github.com/Thimorrow/playwright-blood.git
cd playwright-blood
./pw install
./pw test --browser all examples/guest.spec.ts
```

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
| `./pw build` | Compile the driver and runner |
| `./run.sh` | Run a local Chromium form using Blood without Node |
| `./pw verify` | Run tests, type checks, and compare the example with upstream |
| `./pw conformance` | Run three unmodified upstream locator spec files using local fixtures |
| `./pw inventory` | Compare the maintained API inventory with the pinned upstream tree |
| `./run.sh series` | Compare ten submissions in Blood, direct TypeScript and Playwright |

The conformance run covers [11 cases on each of three engines](evidence/locators.json). This is a small part of the upstream suite. The [status file](tools/status.json) marks partial implementations explicitly. Full protocol compatibility, tracing, recorder, and many browser APIs remain open.

## Performance

[Raw samples](bench/series.json) separate independently submitted operations from operations that must wait for the preceding result. Both paths verify every response. The direct TypeScript control uses the same browser protocol and DOM checks. Timing differences depend on the workflow, browser settings and implementation. See [the benchmark method](bench/README.md) before comparing numbers.
