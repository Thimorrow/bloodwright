# BrowserContext targets and tracing

The compatibility reference is Playwright 1.66.1. Chromium removed Manifest V2 background pages. Each call to `context.backgroundPages()` returns a fresh empty array. A `backgroundpage` listener remains valid and receives no events.

On Chromium, `context.serviceWorkers()` returns a snapshot of the running workers in that context. Register a `serviceworker` wait before triggering registration to observe a new worker. The event and the list share the same worker object. A worker may continue running after the last page closes. Its console messages have a null page. Firefox and WebKit return an empty list.

Use `context.tracing` for browser traces, groups, chunks and HAR recording. The client exports `Tracing` and its option types as type-only imports. The separate `context.request.tracing` implementation records HTTP actions and optional network snapshots in a trace archive, or a separate HAR.

From the repository root, build with `./pw build` and set `CHROMIUM` to the pinned headless shell executable. The native tests use a loopback server and temporary trace files. Without `CHROMIUM` the native cases are skipped.

```sh
BLOOD_NO_VERDICT_CACHE=1 timeout 35 node --test client/test/context-targets-native.test.js client/test/service-workers.test.js client/test/tracing.test.js client/test/events.test.js
bench/node_modules/.bin/tsc --noEmit --strict --target es2022 --module nodenext --typeRoots bench/node_modules/@types --types node client/test/context-targets.types.ts
```

## Locator normalization

`await locator.normalize()` resolves the current match and produces a reusable locator with generated selector text. It preserves frame scope. Without strict selectors, multiple matches select the first element. With strict selectors, ambiguous matches fail. Normalize snapshot references while they are current. Calling `toString()` on the returned locator gives the generated JavaScript locator expression.
