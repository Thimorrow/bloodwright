# Browser sessions from the terminal

`./pw cli` keeps a headless browser open between commands. Command names and output follow Playwright CLI 1.66.1. The browser work runs in the native Blood driver.

```sh
./pw cli open https://example.com
./pw cli snapshot
./pw cli click e6
./pw cli close
```

`open`, clicks and navigation save a snapshot under `.playwright-cli/`. `snapshot` prints one. Elements accept a reference such as `e6`, a CSS selector or a locator in JavaScript, Python, Java or C# syntax. Locators are parsed as data and never evaluated. Run `./pw cli --help` for all commands. `--json` and `--raw` change the output format, and `-s=NAME` selects a session. A failed command exits with 1.

## Chromium profiles

By default, closing a session discards its browser storage. Use `./pw cli -s=demo open --persistent` to reuse a managed profile for that workspace and session. The OS can clean the temporary directory. This is suitable for test data, not long-term storage. `./pw cli -s=demo delete-data` stops the session and removes only its managed profile.

To supply a separate test profile, use `--profile=PATH` or `browser.userDataDir` in the configuration file. The path must be inside the system temporary directory. The CLI leaves these user-supplied folders in place. Avoid storing real credentials in any test profile.

## Processes

[main.js](main.js) is a short-lived client. [daemon.js](daemon.js) owns one browser per session and listens on a private Unix socket. It exits with its browser, when its socket disappears, or after an hour without commands (`--idle-timeout`). Sessions belong to the nearest parent directory with a `.playwright` folder. `./pw cli install` creates it.

`kill-all` closes registered sessions through their private sockets. It leaves unresponsive or unregistered processes alone.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:37a53a7608d94ba4f3cefb08c1681bb853ef4920250dacecd5727e982399b59f -->

The daemon reads `~/.playwright/cli.config.json`, then `.playwright/cli.config.json` or `--config`. It supports `browser.browserName`, `browser.contextOptions`, `browser.launchOptions.executablePath`, `outputDir` and `timeouts`. Context options are limited to those of the [client](../README.md).

Saved snapshots, screenshots, PDFs, and storage states are readable and writable only by the owner. The CLI creates missing output directories with owner-only access and keeps existing directory permissions. Saving over an existing filename replaces that entry, including a symbolic link at that path.

<!-- /coderabbit-ai-generated:v1 -->

`eval` runs JavaScript in the page. `run-code` runs trusted code in the daemon with your user's permissions. Never pass text from a web page to either command. Snapshots, traces and saved storage states can contain credentials.

## Limits

The CLI does not support headed mode, `attach`, `show`, video, recording, WebMCP, test debugging, `install-browser` and `install --skills`. Use `./pw install` for browsers. References inside frames with an opaque origin, such as `data:` URLs, appear in snapshots but cannot be used yet. Service worker messages and requests are not listed. `tracing-stop` writes a zip file instead of Playwright CLI's directory. A dialog that stays open for 30 seconds is dismissed. The daemon needs Unix sockets, so Windows is not supported.

## Upstream tests

The conformance host loads the pinned `tests/mcp/cli-fixtures.ts` and its specs without changes. [reference-cli.mjs](../../tools/reference-cli.mjs) replaces only the MCP fixtures underneath. Build first and pass complete files, for example:

```sh
python3 tools/conformance.py --browser chromium --timeout 45000 mcp/cli-core mcp/cli-route
```
