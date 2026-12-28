# Bloodwright X-Ray

Run from the repository root with Node 25.9.0, Blood 0.0.24 and Python 3.10 or later. Prepare the checkout and dependencies once with `./pw inventory` and `./pw install --reference`. X-Ray checks the pinned revision and requires clean reference sources. It never updates the port status or edits upstream tests.

## Commands

```sh
./pw xray
./pw xray --json
./pw xray --live
./pw xray --live --paired dom --browser chromium
./pw xray --paired dom --paired events --out .reference/my-new-report
./pw xray --live --paired all
```

The default scan reads declarations, implementation sources, protocol metadata and original spec files without executing them. It creates a new local directory under `.reference/`. With `--out`, supply a new directory. `--json` also prints the full report on stdout. Logs and raw test reports may contain local paths and captured test data. Keep them private.

- `Bericht.md` summarizes findings and shows the first items to investigate.
- `priorities.json` groups observed differences, runtime methods, historical failures and static candidates in that order. Counts use different units. Multiple observations can relate to the same defect.
- `report.json` contains both sides of each compared signature, source locations, inventory, possible dependencies, observations and test rows.
- Each paired directory contains `matrix.csv` with the original title, project, both statuses and first blocker. Keep the two raw JSON reports to investigate differences.

## How to interpret a result

The type scan uses the pinned Playwright Core, Test and reporter declarations. It resolves inherited members, aliases, overloaded calls and known matcher interfaces. It compares printed parameter and return types, top-level fields of options, opts and config parameters by position, and literal listener events. An open index signature can accept arbitrary fields. Renamed types, positional overloads, generic parameters, internal type aliases and index signatures can make the comparison inconclusive. The scan does not prove assignability, inspect every nested value or check non-TypeScript language ports. The generated device dictionary is compared as JSON.

`implementationHints` records named methods and some direct assignments. `optionReads` records direct property reads by name across the client. A wrapper, destructuring or a dynamic installation can hide the actual implementation. `specHints` uses simple receiver names in original tests. A reference in a passing file does not establish that the call ran. `native` lists literal client sends and Blood dispatch comparisons. The inventory includes Playwright protocol commands and events. Name matches are leads only because the two protocols differ.

`--live` builds locally and runs a fixed offline document on Playwright and Bloodwright with the same executable for each selected engine. It inspects method names on real objects, checks values and a console event, then compares strict mode, timeout and pre-aborted calls. Error comparisons use the name and first message line. A successful call with a pre-aborted signal is an observed difference. It says nothing about cancellation in the middle of a call. Some objects or methods are only available in particular contexts.

`--paired` runs the reviewed groups from [parity_matrix.py](parity_matrix.py) using their original fixtures or existing local adapters. The choices are dom, events, actions, assertions, unload, handles and elements. `all` selects those groups only. Events run once under the Chromium project label. Keep the default installed browsers for paired tests. The scanner validates the discovered counts, compares unique project, path and title keys, preserves skips, and records missing results as infrastructure failures. Execution is bounded to 90 seconds per live engine and 1,300 seconds per paired group and engine. Use only a trusted checkout. Browser work can be expensive.

`--audit PATH` optionally reads historical `Dateien.csv` and `Tests.csv` files from one directory. The file table needs file, status, catalog, passed, failed, timeout, skipped, unexpectedPass, expectedFailure and reason. The case table needs file, title and status. X-Ray checks the catalog paths, counts, unique titles and outcome totals. It cannot authenticate the original run or infer a matching source revision from these CSVs. The report keeps this data separate from newly executed tests.

Exit 0 means the requested scan completed, even when differences exist. Missing prerequisites, incomplete runs, reference failures and detected source changes produce a nonzero exit. The fingerprint covers implementation and tooling source files, including uncommitted changes. It excludes dependencies, browser binaries and the reference tree. Use an isolated copy when other sessions are editing code.

## Regression checks

```sh
node --test tools/xray/types.test.mjs
python3 tools/test_xray.py
```

## Runtime checks for the compatibility sprint

The signal probes use a pre-aborted controller. After the fill attempt the scanner reads back the field, so a client that rejects but still mutates the field produces a difference. Seven API request probes use an inert URL. The separate API tests exercise a real loopback request, a queued worker, multipart stream disposal and concurrent requests. The scanner also compares normalized selector text and the two BrowserContext target lists on a fresh context.

For extra integration checks, build first and load the repository's browser environment. The nested registration test uses trusted reference files in the regular test host and the restricted discovery host. It checks case titles without launching devices, installing an extension or executing those test bodies.

```sh
./pw build
. ./tools/engines.sh
python3 tools/test_reference_nested.py
BLOOD_TEST_PINNED_MCP=1 node --test tools/reference-mcp-unit-test.mjs
node --test tools/reference-viewer-test.mjs tools/reference-inline-server-test.mjs tools/reference-reporter-html-test.mjs
node --test client/test/api-abort.test.js client/test/selector-abort-errors.test.js client/test/context-targets-native.test.js client/test/locator-normalize.test.js client/test/reconnect-reuse.test.js
```

The trace viewer adapter redirects only the pinned local show-trace fixture. It reuses the UI mode renderer and the Blood trace parser. It accepts a ZIP or opens an empty viewer for a directory, binds to loopback, and serves one random URL. Streaming and uncompressed trace directories remain unsupported. The [HTML reporter and test server](reference-inline-browser-fixtures.md) and [MCP fixtures](reference-mcp-unit.md) have separate scopes.
