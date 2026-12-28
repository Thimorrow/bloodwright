# Runner conformance

The inline adapter is opt-in development tooling for reviewed, trusted fixtures.
Discovery, config files, reporters and test bodies are executable Node code.
The clean child environment and checked output paths are not a security sandbox.
Do not run the whole upstream directory or unreviewed sources.

Build the native runner from the repository root with `(cd runner && blood build --release)`.
The local regression test needs no upstream checkout.

```sh
node tools/reference-inline-test.mjs
```

With the pinned Playwright checkout under `.reference/playwright` and the existing
`bench/node_modules` dependencies, these complete files exercise the adapter.
Use one worker and one engine label. These cases do not launch browsers.

```sh
dir=.reference/playwright/tests/playwright-test
BLOOD_UPSTREAM_REFERENCE=1 ./runner/runner --workers 1 --reuse-browser --json \
  --last-failed-file .reference/inline.last-run.json \
  "$dir/test-info.spec.ts" "$dir/repeat-each.spec.ts" "$dir/override-timeout.spec.ts" \
  "$dir/test-grep.spec.ts" "$dir/match-grep.spec.ts" "$dir/decorators.spec.ts" \
  "$dir/command-line-filter.spec.ts" "$dir/test-list.spec.ts" \
  "$dir/list-mode.spec.ts" "$dir/test-tag.spec.ts"
```

The outer host resolves `./playwright-test-fixtures` to the adapter only for direct
imports by a reference spec under `tests/playwright-test`. Each outer test owns a
temporary output directory. Calls within that test share its files. The adapter
loads local configs separately, runs native Blood discovery, applies project,
title, file and location filters, then submits a private JSON manifest to
the native Blood runner. Blood starts Node hosts, assigns project slots,
enforces deadlines and records attempts, retries and final outcomes. The
adapter presents the native results through the upstream fixture's report
format. One discovery process loads a project's modules in order. Helpers
keep their normal Node module cache while each test file has its own registry.
Blood checks each catalog's identity and order before selecting callbacks.
Each worker loads its selected modules in an isolated registry. The
discovery and worker registries must agree on titles. A temporary event log
preserves the ordering of actual output, including interrupted attempts.

This measures the fixture adapter and Blood together. The public [project loader](../runner/README.md) shares module resolution and file collection. The inline adapter adds its own selection, reporting and decorator handling. Arbitrary CLI commands and live reporters remain unsupported. The inline
adapter can emit v2 blob archives, replay them and render dot, line, list,
JSON, GitHub annotations and JUnit output. Local reporters can receive suite, attempt, step,
output, error and completion callbacks from finished runs. Per-attempt streams retain individual host
writes as UTF-8 text or base64 binary chunks, capped at 256 KiB per stream.
`quiet` hides their console output while keeping report data. The local
development bundle supplies the debug module. Inherited child process
descriptors and the full upstream JSON schema are not supported.
Each child command has a 20-second wall-clock limit, including startup.

## Assertion fixtures

For reviewed assertion fixtures the child uses the local Blood driver and the
pinned Chromium build. Run one outer worker. The browser cases only use a blank
page. Run the four files together after `./pw build` with
`python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 playwright-test/expect-soft playwright-test/expect-configure playwright-test/expect-poll playwright-test/expect-to-pass`.
Project `expect.timeout` and `expect.toPass` options apply to the generated tests.
`test.expect` and `expect` share matchers. A rejected `expect.poll` predicate
stops immediately. `toPass` retries a failing callback. Pending polling stops
when the test ends. A running user callback cannot itself be cancelled.

## Fixture options

The adapter passes JSON project `use` values to declared options. Explicit
`test.use` and `test.extend` overrides take precedence. Setting an option to
`undefined` restores the project value or the declaration default.
`mergeTests` combines extension chains, retaining a shared ancestor once.
The inline catalog rejects worker overrides inside describe groups. The
standalone host still permits switching worker fixtures between scopes.
With `--reuse-browser`, Blood assigns a new worker index to each new host
process. A replacement keeps the parallel slot of its lane.

## Project file selection

The generated project accepts `testMatch` and `testIgnore` as glob strings,
regular expressions, or arrays. By default it checks nested `.gitignore`
files unless `testDir` was set. `respectGitIgnore` overrides that choice.
Basic patterns, comments, directory rules and negations are supported.
Ignored files are excluded before module loading. The collector skips
symlinks, `.git`, `node_modules` and `test-results`, even with a custom match.
The public CLI's standalone directory search is unchanged.

## Shards

The fixture understands `shard` in the generated config or as an N/M argument
and accepts an optional `PWTEST_SHARD_WEIGHTS` string of positive integers.
That value is parsed locally and is never forwarded to the worker environment.
Sequential files and nested serial/default suites form indivisible groups.
Static skips have zero weight unless all cases are skipped. The collector
selects prerequisites after choosing the root projects in the shard. An
empty shard succeeds if the pre-shard selection had tests. These rules select
the fixture's catalog and leave the standalone CLI shard format unchanged.

## Group scheduling

The fixture runs the original test callbacks in native worker slots. An
outer conformance run should use one worker. Inner synthetic projects use
the upstream fixture default of two slots unless explicitly configured.
The global and per-project limits are between one and sixteen. The scheduler
runs serial groups in order and retries their previously successful prefix
after an unexpected failure. Nested projects accept immediate, deferred or
isolated retries, conditional retry counts, seed-based shuffling and
fully parallel groups. Incompatible worker fixtures and failures start a
new process. A failure limit stops queued work and interrupts in-flight work.
A static skip needs no callback. A never-started case is reported separately.
The dot reporter wraps at 80 attempts and distinguishes retries and flaky outcomes.

Run the local end-to-end checks with
`node --test --test-concurrency 1 tools/reference-inline-plan-test.mjs`.
The original retry suite also needs the built Blood HTTP client for a
loopback rendezvous. These configuration and grouping rules currently apply
to the generated project adapter. Standalone CLI files retain their existing
scheduling mode.

## Web servers

A top-level `webServer` entry or list runs in its own
[host](reference-web-server.mjs) with the clean fixture environment. It uses the
public runner's server lifecycle. Servers start before `globalSetup` and stop
after `globalTeardown`. Listing and report merging start none. A `url` must use
`localhost`, `127.0.0.1` or `[::1]`. Server commands are trusted fixture code and
are not network restricted. Startup shares a 20-second budget, graceful
shutdown is capped at five seconds per server and cleanup as a whole at seven.
Server output is added after the run's output. Project-level `webServer` entries
are not supported.

## Dependencies and teardown

Project selection accepts repeated names or wildcard patterns, non-default
projects, dependencies, teardown projects and `--no-deps`. Dependencies run
before their consumers. A failed prerequisite prevents dependent tests from
starting. Teardown runs after its consumers, even after the failure limit.
The outer fixture may supply synthetic string variables to generated tests.
Workers start with a clean environment. Changes and deletions propagate to
dependent projects via the temporary event file, never to the caller.
Process launch and runner control settings are excluded. As for all inline
tests, use only audited local fixtures and never supply real credentials.

## Test modifiers

Worker-only conditions run once per suite before its beforeAll hooks. Test
fixture conditions run before beforeEach. Skips from fixtures, expected
failures, aborts and modifier deadlines are distinct. Registration and
runtime annotations retain their source location. In generated projects,
a lone string in `test.skip` or `test.fixme` is a reason. The standalone
host keeps its existing bodyless placeholder syntax during discovery.

Nested focus can exclude a declared static skip completely from the report.
The metadata assertion helper checks such a declaration against the catalog
and still rejects absent titles, mismatched annotations and excluded runnable
cases. Excluded declarations never contribute to results or counts. Local reporters can replay `onTestBegin` and `onTestEnd`
from the finished attempts. This is not a live reporter interface.

## Fixture validation and lifetimes

The project catalog validates fixture dependencies, missing parameters,
scope mismatches, unsupported configuration overrides and cycles before
starting workers. A worker fixture receives worker metadata. Each all-hook
gets its own test fixture scope, including automatic `all-hooks-included`
fixtures. Built-in per-test pages and contexts are unavailable in all-hooks.
The host preserves promise-valued fixtures and a fixture named `then`.
Discovery groups tests by worker fixture identity. A reused worker checks
subsequent fixture identities against its actual first loaded pool.
Incompatible options fail the attempt instead of running with stale state.

## Timeouts and worker cleanup

The generated project times the test body, beforeEach hooks and ordinary
test fixture setup together. AfterEach and teardown have a fresh budget.
All-hooks and fixtures with explicit timeouts use separate budgets. Each
worker fixture also has its own budget. A timeout preserves the status and
duration for hooks and reports while allowing cleanup to finish. Debug mode
disables callback timers. The outer command limit always remains in force.

A grouped host sends its remaining time to Blood on the private pipe before
each callback and whenever the test changes its timeout. Blood enforces a
hard deadline with a 250 ms delivery allowance to cover synchronous blocks.
Worker teardown errors fail the command separately from the reported test
results. A worker that exits before reporting an attempt still fails that
test. Inline line and list output includes test titles and diagnostics,
without terminal animation.

The inline adapter accepts `global-timeout` in milliseconds and the additional
argument `--pass-with-no-tests`. Before spawning a worker, Blood waits for
the config process to create its artifact directory and rechecks the failure
limit. Once fixture teardown completes, `PWTEST_CHILD_PROCESS_TIMEOUT`
bounds process exit and then separately bounds best-effort artifact removal.
The adapter defaults to 10 seconds per operation and retains the 20-second
native group limit. Default fork output is captured in the current attempt.

## Test resource locks

`lock` accepts a string or list of strings in test and describe details and
in `test.describe.configure`. The current test can inspect `test.info().locks`.
The native project dispatcher acquires all locks of the complete group at
once, across projects, including retries. The special name `-exclusive-`
requires an otherwise idle dispatcher. Waiting slots consume no test budget.
The dispatcher wakes the remaining slots on release or host reuse.

The standalone CLI uses this same lock table with or without
`--reuse-browser`. For a selection containing locks, the scheduling unit
is one file per browser and locks apply to that entire unit. Independent
files can still overlap. The public list and report formats are unchanged.
Run `node --test tools/reference-inline-locks-test.mjs` to check both modes.

## Attachments

`await test.info().attach(name, options)` and the step equivalent copy local
files into the current attempt's attachments directory. They also accept a
string or Buffer body. A missing body differs from an empty one. The fixture
report encodes bytes in base64 and includes a short preview of text attachments
when a test fails. Attachment paths in generated projects must be local regular
files. The useful file lifetime ends when the outer fixture is cleaned up.

## Inline module loading

A config that imports Node’s module API can register hooks during discovery
and again in each worker. The inline host imports ESM test files through those
hooks. With `PLAYWRIGHT_FORCE_ASYNC_LOADER=1`, it probes the module URL before
importing it. A rejected probe is diagnostic under `DEBUG=pw:test` and the
real import still runs. This mode accepts a single `NODE_OPTIONS=--import file:///...`
preload inside the disposable project. The adapter checks the path and imports
it in each host before installing its own async resolver. It never forwards
the option to child processes.

The scheduler prints the shuffle seed so a later run can replay the order.
Line output includes writes during discovery and worker module loading.
Per-attempt streams contain only writes made during that attempt. A failed
suite setup contributes progress for each blocked sibling on each retry,
while the blocked callbacks have no recorded execution. Raw inline output
retains worker colors by default. Set `NO_COLOR` or `FORCE_COLOR=0` to disable
them. The parsed `output` field always removes ANSI styles.

## Attempt directories

Generated projects use the selected output directory or the nearest local
package's `test-results`. Attempt paths include the relative test file,
nested title, unique project ID, retry and repeat. Files are kept by default.
`preserveOutput` also accepts `never` and `failures-only`. Cleanup rejects
the fixture root, source directories and symlink destinations. Listing tests
does not clean up output. `testInfo.snapshotPath` builds a path without
writing snapshots and uses the display name for project suffixes.

## Worker failures

Unhandled errors during a callback belong to that attempt. An expected
failure caused by a detached non-assertion error still retires the worker
before the next test. An unhandled rejection observed after the final
callback is a separate worker error. As in Playwright, an asynchronous
describe callback may register tests synchronously, but may not register
new tests after awaiting work. This applies to generated projects. The
standalone loader keeps support for asynchronous registration.

## JSON results and reporter completion

The adapter records attempt start times, nested user steps, attachment bytes,
failure locations, project metadata and wall time. JSON reporter output files
resolve relative to the selected config. Explicit JSON reporter environment
paths resolve relative to the generated project's working directory.
All output stays in the disposable fixture. Reporter callbacks are replayed
from the finished attempts. An `onEnd` status can change the command exit
code while individual case outcomes remain intact. Reporter exceptions
fail the command and are reported separately from the tests.

## Local blob reports

Use `node --test tools/reference-blob-test.mjs` with the pinned local CLI and
the reference dependencies present. This checks both directions. Two separate
native runs are combined with the Bloodwright reader and with the official
merge command. The reverse test consumes a Playwright-generated archive.
The checks use synthetic files and deliberately failed inner tests.

The reader accepts v2 archives from the same project root with disjoint test
IDs and at most 64 MiB uncompressed per input. Duplicate IDs, unsupported
events and incomplete attempts fail the operation. Only use trusted local
artifacts. The inline fixture writes a real intermediate report under
`blob-report` for the upstream merge variant, reads the archive back and then
runs the selected reporters. The nested test process determines the exit
status. The public `./pw merge-reports` command and the inline adapter use the same
[archive reader](../client/project-blob.mjs). See the [runner guide](../runner/README.md)
for the supported output formats. Inline source maps are resolved from the
supplied bytes. The adapter does not download sources. Reporter callbacks
replay actual hooks and assertions after the run. For the failures reporter the `interactWithTestRunner` fixture follows the
ordered worker journal while the native scheduler runs. It supports
`waitForOutput`, `output` and `exited`. Teardown aborts a pending run. The
`mergeReports` fixture reads local archives with an optional explicit
`--config` argument and does not run the test bodies a second time.
JSON, JUnit and HTML filters are evaluated separately for each destination.
The complete event archive and Perfetto test slices retain every attempt.

Run `node --test tools/reference-reporter-test.mjs tools/merge-reports-test.mjs`
for the local diagnostic, global hook, suite deadline and public CLI controls.
The deadline test verifies that interrupted and never-started callbacks stay
separate and that the worker has exited.

The inline runner applies custom reporters' `preprocess` hooks to the filtered
suite before sharding. Each reporter keeps its instance between planning and
event replay. The Perfetto reporter includes step parameters. Use synthetic
inputs because test parameters and navigation URLs can appear in the report.

`--only-changed` compares a disposable fixture repository with HEAD or the given
revision and includes untracked files. It follows static relative imports.
Aliases and computed paths are outside this check. Watch and UI mode cannot
be combined with the filter.

The [cache module](reference-cache.mjs) covers `cache.spec.ts`. It accepts only
`clear-cache` without arguments, and writes transform entries for inline test
files when `PLAYWRIGHT_TRANSFORM_CACHE_DIR` or `PWTEST_CACHE_DIR` points inside
the test's output directory. Blood does not execute from those entries, so
passing this spec shows their layout and replacement, not runtime caching.

### UI mode fixtures

The private UI adapter opens a fresh Chromium context and serves the UI and
trace viewer on separate loopback origins. Discovery and execution use the
inline runner. The tree, filters, source locations and progress come from
reports and worker events. Only the fixture helpers signal file edits.
The UI can use up to four inner workers for named projects. Runs with a
failure limit use one worker so the UI can stop after the first failure.

A temporary journal records browser and test console messages, response
metadata and API bodies in arrival order. The journal allows the trace
viewer to update during a run. It is limited to 1 MiB per attempt and removed
at teardown. Completed runs also use snapshots and network data from the
trace archives. UI fixtures that create output directories outside their
working directory use sibling directories inside the same private test root.
The inline runner's path checks apply to both directories.

The debug-controller fixture uses the pinned Backend over a private loopback
WebSocket. A local browser adapter connects the controller to Blood contexts,
recorder events and highlights. Reconnecting creates a fresh storage partition
and preserves the logical first page handle. The endpoint only implements the
controller commands exercised by the fixture.

For a focused check with the pinned checkout installed, run
`python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 playwright-test/ui-mode-test-tree playwright-test/ui-mode-test-filters playwright-test/ui-mode-test-update playwright-test/ui-mode-test-watch`.

### Reporter replay

The inline fixture writes its default JSON report to `report.json`. The first
error stays structured in `result.error`. Entries in `result.errors` include
formatted source context. Perfetto slice names include step subtitles.

Blob merges load a config only when requested. A failed attempt or hook in an
input archive is part of the original run. Invalid archives and reporter errors
fail the merge itself. The reference adapter builds the report data from
Blood events and packages the unmodified HTML and trace viewer assets from the
pinned local Playwright development dependency. The public CLI keeps its own
HTML renderer. The reference viewer is for trusted local fixtures only.

### Browser fixtures and traces

Generated projects accept `--browser`, `--headed`, `browserName`, `headless` and `reuseContext`.
Each inner host starts the browsers which the outer process resolved, including the display.
Three complete files cover them. They need all three engines, the full Chromium build and an
X server, because upstream launches WebKit and Firefox and opens visible windows:

```sh
./pw install --headed
for file in playwright.reuse playwright playwright.trace; do
  python3 tools/conformance.py --browser chromium --workers 1 --timeout 46000 \
    --report "$(echo "$file" | tr . -)" "playwright-test/$file.spec.ts" &
done; wait
```

The step identifier of the test runner travels with every driver command. A trace reader
therefore finds one action for a step and the commands behind it. A failed attempt writes
its archive after the worker cleanup. When the failure limit interrupts a running test, the
native runner closes the pipe of its host and waits up to five seconds, so that the host can
save the trace. Which tests run, and in which order, does not depend on this.

The trace pane reads recorded calls, logs, metadata and main-frame DOM snapshots
from the attached archive. Search matches action titles and locator text.
Double-click an action to isolate it and use **Show all** to return to the tree.
The **Call** tab abbreviates long values on screen and copies the full value.
Snapshot replay uses a sandboxed frame with scripts and external resources
blocked. Form values, scroll positions and shadow trees require corresponding
data in the recording. Nested frame replay is unsupported.

Run `node --test tools/reference-ui-viewer-test.mjs` with the installed Chromium
headless shell available through `PLAYWRIGHT_BROWSERS_PATH` to check the viewer
against synthetic archives.
