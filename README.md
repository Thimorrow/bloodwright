# Playwright in Blood

> [!IMPORTANT]
> **Alpha** · Bloodwright is still under development. It is neither a finished product nor a complete port of Playwright.

An experimental browser driver and test runner written in [Blood](https://github.com/anomalyco/blood) for AI agents and TypeScript test suites. Use one browser across many actions, keep state in isolated contexts, and run tests on Chromium, Firefox, and WebKit.

[![CI](https://github.com/Thimorrow/bloodwright/actions/workflows/ci.yml/badge.svg)](https://github.com/Thimorrow/bloodwright/actions/workflows/ci.yml)

[Deutsch](README.de.md) · [Compatibility](PORT.md) · [Benchmarks](bench/README.md) · [License](LICENSE)

This independent project targets [Playwright 1.66.1](https://github.com/microsoft/playwright/tree/4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd). Compatibility is partial. Microsoft does not maintain this project.

See the [Apache-2.0 license](LICENSE), [NOTICE](NOTICE) and [third-party notices](THIRD_PARTY.md).

## Quick start

[Website](https://bloodwright.thimofej.de) · [npm](https://www.npmjs.com/package/bloodwright)

Use Node 24 LTS (24.11.0 or later) or Node 25.9.0 or later on macOS or glibc Linux (arm64 or x64). On [Windows x64](RELEASING.md#windows-x64), use x64 Node and the Visual C++ Redistributable. Native Windows support is experimental. No Blood compiler is required.

```sh
npm install -D bloodwright
npx bloodwright install chromium
npx bloodwright test tests
```

Replace `tests` with your test path. Omit `chromium` to install all three browsers.

### Build from source

On Apple Silicon macOS, install [Blood 0.0.24](https://github.com/anomalyco/blood/releases/tag/v0.0.24), Node 25.9.0 with npm, Python 3 and Git. Put `blood` and `node` on your PATH. The driver uses POSIX pipes. [Linux CI](.github/workflows/ci.yml) exercises Chromium on x86-64.

```sh
git clone https://github.com/Thimorrow/bloodwright.git
cd bloodwright
./pw install
./pw test --browser all --workers 2 --reuse-browser examples/guest.spec.ts
```

`./pw install` installs locked packages in `bench` and downloads matching browser builds to `.reference/browsers`. The test command builds the tools and runs two local cases per browser. Expect six passes. For a smaller check after installation, run `./pw test --browser chromium examples/guest.spec.ts`. Use only trusted tests, even for discovery.

### For agents

Use `./pw mcp chromium` as an MCP stdio server with one `browser_step` tool. For direct JSON lines, use `./pw agent chromium`. Keep the session open, address elements by reference and request only changes since the last observation. Send ordered actions and checks in one call. See [the agent protocol](AGENT-PROTOCOL.md) for a complete example and safety limits.

Use `./pw mcp chromium --origin http://127.0.0.1:3000` for individual tools such as `browser_navigate`, `browser_type` and `browser_snapshot` against a trusted local development server. Results stay inline. The [origin option](AGENT-PROTOCOL.md#named-tools-for-a-local-application) limits explicit navigation, but page scripts and redirects can reach other sites.

### For test suites

Pass a test file or a directory. For example, `./pw test --list examples` lists the discovered tests and `./pw test --browser all --workers 2 --reuse-browser examples` runs them.

Select multiple engines with `--project chromium --project webkit`. By default, half of the logical CPUs run tests at the same time. Use `--workers 1` through `--workers 16` to change that. Tests of a file share a browser and JS module in each engine and worker. Browser contexts are fresh for each test. A failed worker is discarded before retrying. Add `--isolate-tests` if tests require fresh JS module state. See [the runner guide](runner/README.md).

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

[The import example](examples/import.spec.ts) runs a local server, uploads a UTF-8 file, checks session isolation and retries a failed request. Run it with `./pw test --browser all examples/import.spec.ts`. Both examples run unchanged under Microsoft Playwright Test during `./pw verify`.

Discovery imports test modules and runs their top-level code. An API inventory entry alone says nothing about whether a particular test passes. Check the [recorded results and gaps](PORT.md) for your use case.

## Optional Blood Browser backend

[Blood Browser](https://github.com/context-dot-dev/blood-browser) starts faster and uses less memory than Chromium, which suits agents that open many short sessions. It is experimental.

**Use it only for pages you trust.** Blood Browser has [no browser sandbox and no security audit](https://github.com/context-dot-dev/blood-browser/blob/main/SECURITY.md). Use Chromium for everything else.

`./pw install blood` (`npx bloodwright install blood` in the npm package) downloads the tested release 0.1.12 and compares it with a SHA-256 digest stored in this repository. It runs on Apple silicon Macs with macOS 15 and on glibc Linux (arm64 or x64), not on Windows. Set `BLOOD_BROWSER` to use another executable. Without either, the first `blood-browser` on PATH is used. Bloodwright starts it headlessly over a private CDP pipe.

```sh
./pw install blood
./pw test --browser blood examples/guest.spec.ts
./pw agent blood
./pw mcp blood
./pw cli open --browser=blood
```

In JavaScript, import `blood` from `./client/index.js` and call `await blood.launch()`. You can also select `--project blood` or set `use.browserName` to `'blood'`. Chromium remains the default. `--browser all` runs Chromium, Firefox and WebKit. Blood Browser support is experimental. Persistent profiles are unsupported. Custom launch arguments are limited to Blood Browser's supported switches (`--enable-features=WebMCP`, `--disable-features=WebMCP`, `--enable-features=IsolateSandboxedIframes`, `--site-per-process`, `--no-proxy-server`, `--disable-extensions`, `--enable-back-forward-cache`, `--disable-back-forward-cache`, `--window-size=<w>,<h>` with `1..16384`, `--lang=<code>`, `--user-agent=<printable ASCII>`, `--host-resolver-rules=MAP <*.test|*.example> 127.0.0.1`, and `--page-memory-mb=<768..1536>`); unknown switches, `--user-data-dir`, and `--remote-debugging-pipe` are refused. `browser.version()` returns the CDP compatibility version. Run `blood-browser version` for the installed release.

Results with 0.1.12 on an Apple silicon Mac, December 2026:

| Check | Result |
| --- | --- |
| Agent and MCP tests: open, read, click, type, origin policy | Passed |
| 190 original Playwright files, 3,523 cases | 3,428 passed, 58 failed, 31 skipped, 2 failed as expected, 4 passed although Chromium is expected to fail |
| First page in an agent session, median | 24 ms, Chromium 145 ms |
| Memory of the process tree after one form | 48 MB, Chromium 297 MB |

30 of the 58 failures are recorder and inspector tests that need Chromium itself. The other 28 are differences in Blood Browser or its integration, mainly resource timing, offline service workers, a few macOS shortcuts, user agent client hints and closing pages with a loading frame. `page.url()` can lag briefly after a script changes the URL, so two more cases fail in some runs. The run hides Chromium so that no case can pass with it. Repeat it with `python3 tools/conformance.py --browser blood --extended --timeout 30000`. Upstream specs then see the browser name `chromium`, because they fall back to Firefox expectations for unknown names.

## Android emulator tests

The experimental `_android` export returns an empty device list without opening a socket unless `BLOOD_TEST_ANDROID_EMULATOR` names a dedicated test emulator (for example `emulator-5554`). Use only a trusted, isolated loopback ADB server with transport IDs. The default is `127.0.0.1:5037`. The client never starts ADB or installs a driver. It selects only the named online emulator. Always call `await device.close()` in a `finally` block to stop polling and release connections.

The client supports model and serial lookup, shell commands, PNG screenshots and discovery of `webview_devtools_remote_<pid>` sockets. Pass only trusted commands to `shell()`. WebView page attachment uses the Blood Chromium CDP driver and still needs emulator validation. Android browser launch, server connections, APK installation and UI automation are unavailable. Run `node --test client/test/android.test.js` for loopback protocol checks without a device.

## Check the implementation

| Command | What it does |
| --- | --- |
| `./pw bench agent` | Measure startup, action latency, response size and sampled memory |
| `./pw bench workflow` | Compare six workflows with Playwright, cold and warm |
| `./pw bench mcp` | Compare the agent interface with Playwright MCP |
| `./pw bench suite` | Compare the same six tests with one and two workers |
| `./pw build` | Compile the driver, runner and HTTP client |
| `./run.sh` | Run a local Chromium form using Blood without Node |
| `./pw verify` | Run tests, type checks, and compare both examples with upstream |
| `./pw cli open URL` | Control a browser session [from the terminal](client/cli/README.md) |
| `./pw conformance` | Run three unmodified upstream locator spec files using local fixtures |
| `./pw codegen --help` | Record a headless session and generate test code |
| `./pw install --reference` | Install the pinned browsers and additional development fixtures for discovery |
| `./pw install --headed` | Install the pinned browsers and the full Chromium build for `headless: false` |
| `./pw discovery --jobs 2` | List cases across the pinned repository without executing test bodies |
| `./pw conformance --headed --browser chromium library/har.spec.ts` | Run the HAR suite in a visible browser after `./pw install --headed` |
| `./pw conformance --extended` | Run all 136 page files and 54 library files on each of the three browser engines |
| `./pw conformance --all-suites --workers 4 --report matrix` | Run discovery and all five maintained test groups. Check the combined report in `.reference/matrix.json` |
| `./pw gaps [--json]` | Group unverified specs by shared imports and fixtures without running them |
| `./pw probe [--run]` | Plan candidate files or build once and group observed failures. See [targeted checks](tools/parity.md#offene-dateien-prüfen) |
| `./pw xray` | [Compare declarations, trace possible gaps and optionally run paired browser tests](tools/xray.md) |
| `./pw inventory` | Compare the maintained API inventory with the pinned upstream tree |
| `./run.sh series` | Compare ten submissions in Blood, direct TypeScript and Playwright |

The [default locator check](evidence/locators.json) covers 11 cases per engine. The [extended matrix](evidence/conformance.json) contains 3,523 per engine. Four additional groups exercise runner and event fixtures, CLI sessions, MCP tools and Chromium-only APIs. See [the file inventory](evidence/test-files.json) for the group and outcome of each file, including those only listed during discovery.

The current [run history](evidence/follow-up.json) records six unexpected results across four files in the 190-file matrix. The affected files passed on a separate run. They remain open in the inventory until the matrix passes.

Test bodies come from the pinned revision without edits. The Blood runner uses a Node adapter for TypeScript tests and local fixture servers. Some runner features are currently available only to the [development fixtures](tools/reference-inline.md). The MCP adapter also tests disposable file output in a private directory. The [status file](tools/status.json) marks partial API implementations. The trace viewer, UI mode and mobile device runners remain open.

On macOS, WebP output in WebKit requires `cwebp` (`brew install webp`). Chromium, Firefox and other image formats use built-in browser codecs. Use synthetic data for recording. `--http-credentials` includes the supplied credentials in generated code.

## Performance

The [six-test packing list suite](bench/workflows.spec.ts) produced these local medians in milliseconds on Apple Silicon, including startup, discovery, test execution and teardown. Each cell has five runs on the same Chromium executable. Both runners used fresh contexts. The default Blood mode starts a new process per test. Browser reuse is optional.

| Workers | Blood, separate processes | Blood, browser reuse | Playwright 1.66.1 |
| --- | ---: | ---: | ---: |
| 1 | 1,561 | 633 | 1,134 |
| 2 | 944 | 629 | 925 |

### Same script, same browser

`./pw bench workflow` runs one script through both libraries, with the same Chromium binary, sandbox and no emulated viewport. The 26 December 2026 run used eight processes per library in alternating order. Warm runs keep the browser open. Values are p50 / p95 in milliseconds. All runs returned the expected result.

| Workflow | Blood | Playwright 1.66.1 |
| --- | ---: | ---: |
| cold launch + form | 208.4 / 242 | 298 / 379.2 |
| warm navigation | 46.9 / 70.3 | 73 / 88.8 |
| warm form | 80 / 80.9 | 112.6 / 129.2 |
| warm dynamic | 131.9 / 133.4 | 171.2 / 188.6 |
| warm visual | 53.1 / 69.5 | 80.2 / 112.4 |
| warm contexts | 92.7 / 113.4 | 146.4 / 164.9 |
| warm failures | 128.1 / 135.1 | 142.7 / 149.3 |
| cold close | 13.4 / 18.2 | 13.2 / 15.3 |

Median process tree memory was 342 MiB with Blood and 345 MiB with Playwright. [Results](evidence/workflow.json)

### Agent use over MCP

`./pw bench mcp` completes the same form task through each MCP server. Playwright waits 500 ms after an action by default so that late updates reach its snapshot. The last column turns that wait off.

| p50 / p95 | Blood | Playwright MCP | Playwright MCP, no wait |
| --- | ---: | ---: | ---: |
| Cold start to first page, ms | 140.8 / 158.1 | 337.1 / 411.9 | 313.2 / 356.2 |
| Fill, click and read the result, ms | 33.4 / 35.4 | 554.8 / 571.8 | 33.3 / 54.9 |
| Process tree RSS, MiB | 298 | 444 | 441 |
| Server RSS, MiB | 5 | 134 | 134 |
| Tool schema, bytes | 1,062 | 21,838 | 21,838 |
| Replies per task, bytes | 272 | 5,528 | 5,528 |

Without that wait, one action takes the same time in both. In this sample, Blood started faster and used less memory. Reply sizes are not equivalent: Blood lists controls and headings and omits body text by design, while Playwright returns the page text. Blood does not wait for late updates, so use `expectText` after an action with a delayed result. [Results](evidence/mcp.json)

[Suite samples](evidence/suite.json) · [Reproduction steps](bench/suite.md) · [Agent samples](evidence/agent.json)

These small local tests measure a workflow. They do not establish a general language advantage or broad compatibility.

[Raw samples](bench/series.json) separate independently submitted operations from operations that must wait for the preceding result. Both paths verify every response. The direct TypeScript control uses the same browser protocol and DOM checks. Timing differences depend on the workflow, browser settings and implementation. See [the benchmark method](bench/README.md) before comparing numbers.


## Contributing

Run `./pw check` to check and lint the Blood packages without downloading browsers. The [contribution guide](CONTRIBUTING.md) covers setup, focused tests and fork CI. See the [roadmap](ROADMAP.md) and [instructions for coding agents](AGENTS.md). Use the [security policy](SECURITY.md) for sensitive reports. See the [release checklist](RELEASING.md) before distributing a source archive.
