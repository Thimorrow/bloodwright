# Browser sessions from the terminal

`./pw cli` keeps a headless browser open between commands. Command names and output follow Playwright CLI 1.66.1. The browser work runs in the native Blood driver.

```sh
./pw cli open https://example.com
./pw cli snapshot
./pw cli click e6
./pw cli close
```

`open`, clicks and navigation save a snapshot under `.playwright-cli/`. `snapshot` prints one. Elements accept a reference such as `e6`, a CSS selector or a locator in JavaScript, Python, Java or C# syntax. Locators are parsed as data and never evaluated. Run `./pw cli --help` for all commands. `--json` and `--raw` change the output format, and `-s=NAME` selects a session. A failed command exits with 1.

## Device emulation

Use `./pw cli open --mobile URL` for the Pixel 10 preset in Chromium or the iPhone 15 preset in WebKit. Choose a device with `./pw cli open --device="iPhone 15" URL`. The chosen browser engine stays the same. To launch a local Chrome installation in a disposable profile, use `--browser=chrome`. Set `CHROME_PATH` when Chrome is outside its standard macOS or Linux location.

## Dashboard feedback

Run `./pw cli show` and open the printed loopback URL. Choose a session and click **Take screenshot**. Drag a rectangle, type a note and press Enter. **Done annotating** keeps the capture in the sidebar. Add another screenshot, reopen a thumbnail or remove it. **Submit** saves a ZIP containing numbered PNGs and `feedback.md` with page details, pixel coordinates and notes. Cancelling the save picker keeps the collection open.

With an open session, `./pw cli -s=demo show --annotate` waits for feedback at the printed URL. **Submit** sends this collection to the waiting CLI, which saves PNGs under `.playwright-cli/` and prints Markdown. **Cancel** or removing the last capture ends the request without saving. The dashboard accepts one pending request and up to 64 MiB of encoded data per submission. It shows still images from the current workspace. Use `./pw cli show --kill` to stop it before switching workspaces. Use only disposable test sessions and review screenshots and URLs before sharing.

## Chromium profiles

By default, closing a session discards its browser storage. Use `./pw cli -s=demo open --persistent` to reuse a managed profile for that workspace and session. The OS can clean the temporary directory. This is suitable for test data, not long-term storage. `./pw cli -s=demo delete-data` stops the session and removes only its managed profile.

To supply a separate test profile, use `--profile=PATH` or `browser.userDataDir` in the configuration file. The path must be inside the system temporary directory. The CLI leaves these user-supplied folders in place. Avoid storing real credentials in any test profile.

## Processes

[main.js](main.js) is a short-lived client. [daemon.js](daemon.js) owns one browser per session and listens on a private Unix socket. It exits with its browser, when its socket disappears, or after an hour without commands (`--idle-timeout`). Sessions belong to the nearest parent directory with a `.playwright` folder. `./pw cli install` creates it.

`kill-all` closes registered sessions through their private sockets. It leaves unresponsive or unregistered processes alone.

The daemon reads `~/.playwright/cli.config.json`, then `.playwright/cli.config.json` or `--config`. It supports `browser.browserName`, `browser.contextOptions`, `browser.launchOptions.executablePath`, `outputDir` and `timeouts`. Context options are limited to those of the [client](../README.md).

Saved snapshots, screenshots, PDFs and storage states are readable and writable only by the owner (`0600`). Missing output directories are created with owner-only access (`0700`) while keeping existing directory permissions. Saving over an existing path replaces that entry, including a symbolic link at that path.

`eval` runs JavaScript in the page. `run-code` runs trusted code in the daemon with your user's permissions. Never pass text from a web page to either command. Snapshots, traces and saved storage states can contain credentials.

## Limits

The CLI does not support `open --headed`, `attach --endpoint` and test debugging with `pause-at`, `resume` or `step-over`. `install-browser` lists builds and shows dry runs. Use `./pw install` to download browsers. Service worker messages and requests are listed in Chromium only. A dialog that stays open for 30 seconds is dismissed. On Windows the daemon uses a named pipe instead of a Unix socket.

## Upstream tests

The conformance host loads the pinned `tests/mcp/cli-fixtures.ts` and its specs without changes. [reference-cli.mjs](../../tools/reference-cli.mjs) replaces only the MCP fixtures underneath. Build first and pass complete files, for example:

```sh
python3 tools/conformance.py --browser chromium --timeout 45000 mcp/cli-core mcp/cli-route
```

## Local dashboard

Run `./pw cli show` and open the printed loopback URL. The dashboard groups
sessions by workspace and shows tabs from CLI daemons and browsers bound over
private Unix sockets. Use `-s=NAME show` to choose the initial session.
`./pw cli show --kill` stops the dashboard without closing those browsers.

Select a tab to view it. Enable interactive mode and focus the screen to send
keyboard input. The address bar navigates the selected tab. Changing tabs,
leaving the screen or disconnecting releases held keys. In a Chromium viewer,
Record video captures the displayed frames as WebM. Stop and save the recording
before leaving the page. Treat the dashboard URL and captured data as private.
