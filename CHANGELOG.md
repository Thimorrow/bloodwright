# Changelog

## Unreleased

- Added action annotations during screencasts and separate HAR recording for API requests.
- Added a local UI fixture for listing, filtering, running and watching generated test projects.

- Added inline reporter preprocessing, Perfetto step details and Git change filtering for local test fixtures.
- Added page traffic recording with `context.tracing.startHar()` and `stopHar()`.

- Added `page.screencast` overlays with `showOverlay`, `showOverlays` and `hideOverlays`. `toHaveScreenshot` leaves them out.
- Added `page.webmcp` and `frame.webmcp` to list and call WebMCP tools in Chromium launched with `--enable-features=WebMCP`.
- Recorded WebSocket handshake metadata in HAR and corrected fixture types and inline worker cleanup.
- Added browser and context API logging without arguments and opt-in Istanbul coverage for trace chunks.
- Added ARIA snapshot files and comparison of JPEG and WebP snapshots by decoded pixels. The inline test adapter supports ARIA source updates.
- Added JSX and TSX test discovery, C# device settings and proxy output for C# library recordings.
- Fixed CLI clicks inside nested frames and synchronous locator reads in Firefox contexts with JavaScript disabled.

- Added the `locateOnlyVisible` context option, which limits locators to visible elements.
- Codegen can save HAR recordings with `--save-har` and filter requests with `--save-har-glob`. Generated scripts replay the archive.

- Added the `proxy` option for browsers, contexts and API requests in Chromium, Firefox and WebKit, with bypass rules and proxy authentication.
- Added video recording with `recordVideo` and `page.video()` for Chromium, Firefox and WebKit.
- Added HAR recording with `recordHar` and replay with `routeFromHAR` for pages and contexts in Chromium, Firefox and WebKit.
- The `list`, `line` and `dot` reporters of a project config print each attempt as soon as it ends.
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
