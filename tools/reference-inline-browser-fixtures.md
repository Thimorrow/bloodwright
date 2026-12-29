# HTML reporter and test-server conformance

These fixtures run trusted, offline Playwright projects through Blood. They
require Node 25.9.0, Blood 0.0.26, the benchmark dependencies and a built
runner. For upstream checks use the revision in [PORT.md](../PORT.md) under
`.reference/playwright` and the sandboxed Chromium Headless Shell from
`./pw install`. Never run unreviewed tests, configs or server commands.

## Local checks

```sh
node --test tools/reference-inline-server-test.mjs tools/reference-reporter-html-test.mjs
```

The local checks use no browser. They exercise test selection over WebSocket,
failure and output events, direct and merged HTML, symlink rejection, and
ZIP contents over HTTP.

## Pinned checks

Run from the repository root on Linux with the pinned shell in `CHROMIUM`.
Each filter is a literal substring. The list command loads both spec files
without running their bodies.

```sh
export BLOOD_UPSTREAM_REFERENCE=1 BLOOD_UPSTREAM_URL=http://127.0.0.1 BLOOD_NO_VERDICT_CACHE=1
dir=.reference/playwright/tests/playwright-test
run_reference_fixture() {
  timeout -k 4 100 ./runner/runner --workers 1 --reuse-browser --json --timeout 12000 \
    --last-failed-file .reference/report-last.json "$@"
}
run_reference_fixture --list "$dir/reporter-html.spec.ts" "$dir/test-server.spec.ts"
run_reference_fixture "$dir/test-server.spec.ts"
for text in 'should generate report' 'show-report' 'report location' 'clashing folders' \
  'unpacked report' 'report title' 'title from env' 'testId=test.id' 'PLAYWRIGHT_HTML_OPEN' \
  'should render annotations' 'should include stdio' 'should render text attachments' \
  'file-browser friendly' 'HTML attachments in new tab' 'should not throw when attachment is missing'
do
  run_reference_fixture --filter "$text" "$dir/reporter-html.spec.ts" || exit 1
done
```

## Scope

The inline HTML writer packages Blood results for the static viewer in
`bench/node_modules/playwright-core`. It uses the existing intermediate blob
round trip when requested. The public CLI's HTML output stays independent.
The private `show-report` helper serves ZIP members directly on loopback,
with a 64 MiB limit per member. It never extracts the archive or opens a
browser automatically. Trace viewer assets, source snippets and full step
formatting remain incomplete.

The test-server adapter accepts one local WebSocket client at a random path.
It uses the installed protocol client, native inline discovery and execution,
and real fixture config and web-server processes. Setup and project servers
stay alive until teardown. File watching covers previously discovered files
and static relative imports inside the fixture. Refresh discovery and watch
selection after changing the dependency graph. Listing files currently runs
discovery. Attempt events and pause requests are handled after execution.
Stopping a pause releases its pending response. Live interruption of a running
worker and the complete editor protocol remain unsupported.
