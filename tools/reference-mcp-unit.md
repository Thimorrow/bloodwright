# Offline MCP fixture checks

Use Node 25.9.0 from the repository root. Install the locked dependencies
in `bench` and `tools/reference-deps`. The first command runs local checks.
The second also executes trusted TypeScript from the Playwright reference
at `4222ebe7f99e30789ee65f29b14ac9f29f7ff9bd` under `.reference/playwright`.
Only enable it with reviewed fixtures, including their transitive imports.

```sh
node --test tools/reference-mcp-unit-test.mjs
BLOOD_TEST_PINNED_MCP=1 timeout 60 node --test tools/reference-{mcp-unit,mcp-config,unit}-test.mjs
```

The host resolves Commander and zip.js from their original spec imports.
The debug check uses the installation fixture's filename as the resolution
parent for ESM and CommonJS. It never loads the fixture or runs installation tests.

The config spec runs as a standalone unit suite with the upstream default
`mcpBrowser` option of `chrome`. The helper parses a subset of flags and
merges explicit config files, environment values and command options.
It reads the fixture's designated global config directory only when supplied.
It does not read the user's home profile. Its sandbox values describe the
requested configuration only. No launch or live MCP policy consumes them.

On Linux the original config spec produced 84 passes and one Windows-only
skip across 85 callbacks. All 15 original annotation titles loaded through
the runtime host. No dashboard callback ran. The separate annotation helper
accepts captured frames, writes results through Blood's response writer,
and builds a feedback ZIP. Local tests cover empty and cancelled results,
single and multiple images, snapshots and repeated ZIP export. They do not
exercise dashboard drawing, picker interaction, transport or disconnects.
The helper is not wired into a live dashboard. No browser build is needed
or launched by these checks.

## Local page actions

The reviewed run-code reference suite uses `reference-page-actions.mjs`.
It interprets a limited subset of TypeScript syntax against a real Chromium
page in the disposable fixture. Only named operations on the supplied page,
locators and routes are available. Fetches use a relative path on the
fixture origin. File input is limited to one regular JavaScript file inside
the attempt directory. The interpreter does not load modules or evaluate
the supplied text in Node. It is not a general JavaScript runtime. The
public MCP server still rejects `browser_run_code_unsafe`.

Run `node --test tools/reference-mcp-local-test.mjs` to check the restrictions.
Run the original suite with
`python3 tools/conformance.py --browser chromium --workers 1 --report actions mcp/run-code.spec.ts`.
