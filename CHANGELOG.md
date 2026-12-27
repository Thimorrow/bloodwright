# Changelog

## 0.1.2

- The npm CLI now includes experimental native Windows x64 builds for the driver, runner and API. Windows requires x64 Node and the Visual C++ Redistributable.

- `./pw test` runs with half of the logical CPUs and reuses browsers by default. Use `--workers 1` for serial runs and `--isolate-tests` for a new process per test.
- Projects with `fullyParallel` share workers and browsers between files instead of starting a new pair for each file.
- Commands no longer wait for the idle event poll, and clicks on links and submit buttons return at once when the page cancels the default action.

## 0.1.1

- Updated the driver, runner and API client to Blood 0.0.24.

- Added temporary persistent profiles for Firefox and WebKit, and the `bypassCSP` context option for all three browsers.
- Clicks check their target again when the press arrives. A press on an element that replaced or covered the target no longer reaches the page and is retried.
- CDP sessions can send commands, such as `Debugger.resume`, while a call to a paused page is still waiting.
- Added the `proxy` option for browsers, contexts and API requests in Chromium, Firefox and WebKit, with bypass rules and proxy authentication.
- Added video recording with `recordVideo` and `page.video()` for Chromium, Firefox and WebKit.
- Added HAR recording with `recordHar` and replay with `routeFromHAR` for pages and contexts in Chromium, Firefox and WebKit.
- The `list`, `line` and `dot` reporters of a project config print each attempt as soon as it ends.
- `page.evaluate` works again in Chromium after a page replaced or removed its global `JSON`.
- Chromium screenshots start again when a navigation makes the browser report a failed capture.
- Added native Chromium performance traces with categories, optional screenshots and file output.
- Added form controls, file uploads, touch and drag actions on frames. Firefox retires workers of a replaced frame before reporting its navigation.
- Added 17 named MCP tools for local applications with inline results behind the explicit `--origin` option.
- Added complete test discovery and a combined conformance command with separate results for skipped tests and expected failures.
- Added nested frame locators across origins, per-frame execution context cleanup, screenshot queues, PNG comparison options and numbered snapshot names.
- Added CLI profile reuse for temporary Chromium data, worker resource locks, and JSON and attachment support in the runner test adapter.
- Added Chromium service worker offline emulation and a headless recorder with device presets. WebKit on macOS uses the optional cwebp encoder for WebP.

- Added an independent Blood driver for Chromium, Firefox and WebKit and an experimental TypeScript compatibility client.
- Added a native test runner, retries, filtering and JSON reports.
- Added upstream locator comparisons, browser microbenchmarks and Linux CI.
- Added the JSON lines agent, MCP stdio interface, compact snapshots and document-scoped references.
- Added `./pw cli`, a terminal client that keeps a browser session open between commands, with snapshots, routes, storage and dialogs, and a fixture adapter for the unmodified upstream CLI specs.
- Added bounded parallel workers, opt-in browser reuse, failure recovery tests and a reproducible suite comparison.
- Added Heaven CI for eligible private runs with a GitHub-hosted path for public and fork workflows.
- Added cookies, storage state, permissions, input devices, handles, uploads, screenshots, PDF, dialogs, page events, API requests and trace recording to the client.
- Added `devices` and the `viewport`, `screen`, `deviceScaleFactor` and `isMobile` context options. Pages now start at 1280 by 720 unless `viewport` is null.
- Added runner fixtures, hooks, sharding, repeats, `--max-failures`, `--forbid-only` and JUnit reports.
- Prepared the next Chromium context in the background once a client opens a second one.
- Matched Playwright's Chromium switches for timers, screenshots and startup, and its 30 second limit for Firefox and WebKit commands.
- Added workflow and MCP comparisons with Playwright, and types for `expect` and type imports from `@playwright/test`.
- Added JS and CSS coverage and CDP sessions for pages, frames and browsers in Chromium.
- Allow nested evaluations through exposed functions and report interrupted evaluations on navigation and frame detachment.
- Added popup events, console argument handles and per-document console and error history.
- Run API requests in parallel and abort them on dispose. Added request cookie methods, Basic auth challenges and per-origin credentials, deflate and Brotli bodies, `timing()` and `securityDetails()`.
- Preserve WebKit media preferences across renderer changes and apply context media settings to new tabs.
- Added temporary persistent profiles, loopback `connectOverCDP` and a checked debugging port for Chromium.
