# Changelog

## Unreleased

- Isolated runs now list each file independently. Reused workers keep incompatible fixtures apart and report failed discovery without retrying the import. Chromium keeps its default network service isolation on Linux.
- The TypeScript loader handles auto-accessors, type-only exports and CommonJS imports with URL suffixes. Interactive locator generation supports Python, Java and C# with the smaller DOM helper.

- Browser and API HAR recordings now use a valid `Max-Age` to determine cookie expiry even when `Expires` comes later in the same header.
- Traces of failed tests can be diagnosed offline. Test steps and browser actions share one time axis, `goto` lasts until its load state and records its error, and failed assertions show their message and source line. `trace open` reports incomplete traces and leaves nothing behind when an archive is broken.
- Firefox traces contain console messages and page errors. Firefox and WebKit traces contain response bodies. DOM snapshots remain limited to Chromium.
- `bloodwright install blood` downloads the tested Blood Browser 0.1.12 and verifies its checksum. `bloodwright agent blood` and `bloodwright mcp blood` now work in the npm package. Blood Browser is experimental and has no sandbox, so use it only for pages you trust.
- Reduced runner startup and per-test overhead across Blood Browser and Chromium: native Node TypeScript loading without eager `typescript.js`, in-process npm CLI wrapper (`tools/npm/bin.mjs`), lazy client/reporter/server imports, batched CDP page setup with pre-applied default viewport and combined `newContextAndPage`, `reuseContext` single-page resets, split core/lazy `DOM_SCRIPT` probe (−53% wire size on hot paths), zero-polling channel multiplexing in the Blood driver, fast-path `PageTask` completion, pipelined Chromium press/release clicks, workers which boot during discovery or discover their own file, dynamic worker file stealing, and Blood Browser spare layout/utility-world pre-warming.
- Fixed JSON line framing in `client/driver.js` so raw U+2028/U+2029 characters inside JSON payloads no longer split replies, restricted the 16 ms click stability span to `BLOOD_FAST_FRAMES=1` to avoid extra animation frames at 60 Hz, fixed clicks on pages that close during `mousedown`, and fixed a WebKit `setOffline` race when popups close mid-update.
- With `fullyParallel`, idle workers take over single tests of a busy file instead of waiting for it. Serial groups stay together, which a split across workers could break before.
- Fixed `Cannot find module` errors in projects without `"type": "module"` when TypeScript configs or specs import local files without an extension, through `tsconfig` paths or from `@playwright/test`.
- `--require` and `--import` in `NODE_OPTIONS` resolve from the project folder and run there, for example `--require tsconfig-paths/register` or `--require dotenv/config`.
- Imports without an extension prefer `.js` over `.ts` when both files exist, as in Playwright.
- TypeScript files keep Playwright's semantics when Node loads them without the compiler: imports which only types mention are dropped, and sources with `require()`, angle-bracket assertions or an older class field target are compiled. Test files no longer share module state from discovery with the first test, a reused worker never runs tests of another browser, and dependent projects see test files which their dependencies generate or remove.

## 0.1.3
- Bloodwright runs on Node 24 LTS from 24.11.0 as well as on Node 25.9.0 and later.
- Chromium accepts common Linux and container launch arguments such as `--disable-dev-shm-usage` and `--use-gl=angle`. `--no-sandbox` works only if you pass it yourself. The sandbox stays on by default.
- Bloodwright finds browsers in the standard Playwright caches. If no cache has the pinned revision, it uses the newest one in the first cache with that browser.
- A browser that exits early is reported with its exit code or signal. Slow browser starts under load get 30 seconds instead of 10, and an aborted start no longer leaves browser processes behind.
- Fixed stalled runs when browsers wrote a lot of error output with several workers.
- `browser_step` and the agent protocol accept `includeText` for visible page text and `settleMs` to wait until the page stops changing.
- Actions wait up to 30 seconds for an element by default instead of 3. In tests only the test timeout limits them, as in Playwright, and the error names the waiting line.
- Numeric matchers such as `toBeGreaterThan` reject `null`, strings and other non-numeric values instead of converting them.
- The JSON report includes errors raised before the first attempt of a test.
- A dialog handler can wait before it calls `accept()` or `dismiss()`. Before, the click which opened the dialog blocked the answer and the page.
- Closing a Chromium page again right after a dismissed `beforeunload` dialog opens the dialog again. On Linux the second close was often lost.
- An evaluation that finished right before its page closed returns its result instead of failing with "Target page, context or browser has been closed".
- Fixed Firefox navigations that failed as interrupted when the error page of an earlier failed navigation arrived late.
- Fixed Firefox resources that were reported as aborted when they started just before their document was committed. HAR recordings lost these responses and stalled when replayed.
- Fixed rejected Firefox WebSockets that were sometimes reported as `CLOSE_ABNORMAL` instead of with their HTTP status.
- A fixture teardown that ends at the same moment as its timeout no longer loses its last output under load.
- Added local Selenium Grid 3 and 4 support for Chromium and installed Google Chrome channels.
- Fixed CDP attachment on Chrome versions that reject an explicit default context ID.

- Added the `clientCertificates` option for pages and API requests of browser contexts, persistent contexts and the test runner. It works with HTTP and SOCKS proxies and HTTP/2.
- Chromium accepts the launch argument `--disable-http2`.
- Added context-level `bypassCSP` and the Chromium `launch-server` CLI entry point.
- Fixed page retention after closing contexts, evaluation after a page replaces JSON and subframe navigation ordering.

- Added `./pw xray` to compare declarations, API behavior and selected original test suites.
- Added cancellation for DOM operations and individual HTTP requests, including queued requests and multipart uploads.
- Added locator normalization, typed context tracing and service worker events after the last page closes.
- Fixed a context reuse deadlock and restored a blank page on compatible local BrowserServer reconnects.
- Added offline reference fixtures for the HTML reporter, test server and local trace archives.


- Added browser servers with contexts shared between clients, `./pw run-server` with one browser for each client, `wss://` endpoints and `exposeNetwork`.
- `video.path()` and `download.path()` fail for a browser connected with `connect()`, as in Playwright. Use `saveAs()`.
- `connectOverCDP` accepts a transport object, `remote-debugging://` addresses of temporary profiles and a loopback `HTTP_PROXY`. It reports existing child frames and writes trace files into `artifactsDir`.
- `launch({ channel: 'chromium' })` uses the complete Chromium build if it is installed.
- Fixed hover timeouts when dragging into or out of an iframe that receives trusted drag events.

- Added action annotations during screencasts and separate HAR recording for API requests.
- Added a local UI fixture for listing, filtering, running and watching generated test projects.
- Added headed mode with `headless: false`. Chromium needs the full build from `./pw install --headed`. Browser servers stay headless.
- Added the `reuseContext` fixture option, which keeps one Chromium context for consecutive tests and clears its pages, storage, cookies and permissions in between.
- Added `video.show` for test titles and actions in recordings, and page console helpers with `PWDEBUG=console`.
- Traces join the commands of one client call, include ARIA snapshots and API requests, and cover the worker cleanup of a failed inline test. Set `BLOOD_TRACE_INPUTS=1` to include input values in action parameters for non-password fields.
- A timed out test reports each call it was waiting for. Time spent in `page.pause()` or a paused debugger no longer counts towards the test timeout.
- Browsers, contexts and API contexts which a configured test creates itself inherit the options of the test. `import()` works inside functions passed to `page.evaluate()`.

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
