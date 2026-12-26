# Roadmap

The long-term target is an independent Playwright-compatible runtime. Compatibility is measured against a pinned upstream tree. The [coverage inventory](tools/status.json) tracks evidence and gaps. Proposed speedups remain hypotheses until reproduced with equivalent checks.

## High priority · Interactive agents · In progress

**Problem.** An agent spends time starting browsers and reading repeated page state. Keep a browser alive, return a bounded representation and send only changes when possible. Batch actions in order. Preserve trusted input, fail on stale targets and stop the batch at the first error.

**Acceptance.** Exercise a real form on all three engines. Test redaction of form values, unchanged responses, replacement of controls, cross-context isolation, invalid requests and cleanup. Publish per-workflow latency, response bytes and sampled memory with the measurement method.

## High priority · Test suites · In progress

**Problem.** Repeated startup dominates short tests. Bound concurrency and reuse processes only when state can be isolated. Preserve timeouts, retry semantics and deterministic reporting.

**Acceptance.** Compare identical TS specs and browser binaries with one and two workers. Detect a missing or failed test before producing benchmark results. Include test isolation, timeout and retry regressions. Track the cost of startup separately.

## High priority · Browser compatibility · In progress

**Problem.** Existing suites rely on reliable events and locator semantics. Add full upstream spec files by area, preserving test bodies. Prioritize navigation, frames, accessible names, shadow DOM, keyboard and request handling.

**Acceptance.** Record the scoped files and every result by browser, including skips and failures. Avoid inferring compatibility from a method name.

## Medium priority · Debugging and distribution · Planned

**Problem.** Failed tests need useful traces, and users should be able to change packages without rewriting imports. Build trace capture and playback, improve reports and validate installation in a separate consumer project.

**Acceptance.** Diagnose an intentionally failing test offline, verify that secrets are excluded, then install into a clean consumer and run existing tests without editing sources. Use the [source archive checklist](RELEASING.md) to test a clean extraction. Publishing a package is a separate release decision.
