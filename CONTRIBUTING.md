# Contributing to Bloodwright

A useful first PR can be a failing example, a documentation correction or a fix for one browser behavior. Check [open issues](https://github.com/Thimorrow/bloodwright/issues) and [pull requests](https://github.com/Thimorrow/bloodwright/pulls) for overlapping work. For a new API or a large change, describe the use case first and link the relevant [roadmap item](ROADMAP.md) or [decision](DECISIONS.md).

Fork the repository, clone your fork and create a branch from current upstream `main`. Run the commands below from the repository root. Documentation changes only need a check of the affected text, examples and links.

## First check without browsers

Use Blood 0.0.26. On Linux x86-64, the installer checks the downloaded archive and needs a new destination directory. Run the first two lines once, then export the path in each new shell.

```sh
mkdir -p "$HOME/.local/opt"
tools/install-blood-linux.sh "$HOME/.local/opt/blood-0.0.26"
export PATH="$HOME/.local/opt/blood-0.0.26:$PATH"
./pw check
```

On macOS, install the matching [Blood release](https://github.com/anomalyco/blood/releases/tag/v0.0.26), put its directory on your PATH and run `./pw check`. This checks and lints the driver, runner and HTTP client. It runs no tests.

## Pick a test for your change

Use Node.js 25.9.0 (see [.node-version](.node-version)), npm and Python 3. Native builds need Clang 16 or newer and a linker. On Ubuntu 24.04, install `clang` and `lld`. On macOS, use the Xcode command line tools.

| Area | Start here | Focused check |
| --- | --- | --- |
| Test discovery and scheduling | `runner/`, `client/spec-worker.mjs` | Run the browser-free example below |
| Launch options and browser connections | `client/attachment.js`, `attach.blood` | Run the browser example below |
| HTTP client | `api/` | `(cd api && BLOOD_NO_VERDICT_CACHE=1 blood test)` |

For example, to work on test discovery without installing any browsers:

```sh
npm ci --prefix bench --ignore-scripts --no-audit --no-fund
(cd runner && blood build --release)
node tools/runner-discovery-test.mjs
```

For browser launch changes, load the installed browser paths in the test shell. Without them, the native tests can be skipped.

```sh
./pw install
./pw build
sh -ec '. ./tools/engines.sh && : "${CHROMIUM:?Chromium missing}" "${FIREFOX:?Firefox missing}" && node --test client/test/attachment-native.test.js'
```

Reproduce the problem with a small local fixture. Check the resulting state and an appropriate failure case. Keep upstream tests and assertions unchanged. Only run trusted specs, as discovery imports their code.

On minimal Ubuntu images, install `fonts-dejavu-core` before running WebKit. Without a usable default font, text links can have zero height and clicks time out even in upstream Playwright.

For the full suite, run `./pw install`, `./pw build` and `./pw verify`. For driver changes, also run `./pw conformance`. See [the command reference](README.md#check-the-implementation) for details. If an engine or tool is unavailable, include the gap in your PR.

## Open a pull request against main

Explain what failed before, what changed and how to reproduce it. Include commands, results, browser versions and any checks you skipped. For public behavior changes, update tests, declarations, documentation and the changelog. For performance claims, include hardware, runtime, workload, sample count and raw timings. Keep assertions, timers and browser options identical in the control run.

Fork PRs use GitHub-hosted Linux runners. If GitHub shows **Approval required**, a maintainer needs to approve the workflow. You can leave the PR open while you wait. Check the **linux** job itself for the result. If your branch conflicts with main, update it from upstream, preserve both sets of regression tests and rerun the affected checks.

Only submit code and fixtures you have the right to share. For imported material, document the source revision, modifications and [third-party notices](THIRD_PARTY.md). Contributions are under the project's Apache-2.0 license.

Keep credentials, personal browsing data, caches and private traces out of reports and commits. Report sensitive issues [privately](SECURITY.md). Follow the [code of conduct](CODE_OF_CONDUCT.md).
