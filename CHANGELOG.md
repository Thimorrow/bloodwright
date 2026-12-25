# Changelog

## Unreleased

- Added an independent Blood driver for Chromium, Firefox and WebKit and an experimental TypeScript compatibility client.
- Added a native test runner, retries, filtering and JSON reports.
- Added upstream locator comparisons, browser microbenchmarks and Linux CI.
- Added the JSON lines agent, MCP stdio interface, compact snapshots and document-scoped references.
- Added bounded parallel workers, opt-in browser reuse, failure recovery tests and a reproducible suite comparison.
- Added Heaven CI for eligible private runs with a GitHub-hosted path for public and fork workflows.
- Added cookies, storage state, permissions, input devices, handles, uploads, screenshots, PDF, dialogs, page events, API requests and trace recording to the client.
- Added runner fixtures, hooks, sharding, repeats, `--max-failures`, `--forbid-only` and JUnit reports.
- Prepared the next Chromium context in the background once a client opens a second one.
- Matched Playwright's Chromium switches for timers, screenshots and startup, and its 30 second limit for Firefox and WebKit commands.
- Added workflow and MCP comparisons with Playwright, and types for `expect` and type imports from `@playwright/test`.
- Allow nested evaluations through exposed functions and report interrupted evaluations on navigation and frame detachment.
- Added popup events, console argument handles and per-document console and error history.
- Preserve WebKit media preferences across renderer changes and run 35 unmodified upstream files with `./pw conformance --extended`.
