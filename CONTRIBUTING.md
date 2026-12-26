# Contributing

Start with [the setup](README.md) and [the roadmap](ROADMAP.md). Small changes that fix a specific browser behavior are especially useful.

1. Reproduce the problem with a local fixture or an unchanged test from the pinned Playwright checkout.
2. Keep assertions meaningful. A test that clicks should verify the resulting state. Include failure cases such as a detached element or a closed context.
3. Run `./pw verify` and, for driver changes, `./pw conformance`. Describe skipped engines and any warnings. A quick Linux setup is described in [AGENTS.md](AGENTS.md).
4. Include tests and type declarations with public API changes. Mention compatibility limits and decision impact in your pull request. Update the changelog for user-facing changes.
5. For performance claims, include the command, hardware, runtime and browser versions, workload, sample count and raw distribution. Keep the original assertion, timer and browser options in the control run.

Only submit code and fixtures you have the right to share. Document the source revision, modifications and [third-party notices](THIRD_PARTY.md) for imported material.

Do not upload credentials, local caches, personal browsing data or private traces. See [SECURITY.md](SECURITY.md) for private reporting. Community expectations are in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Contributions are under the project's Apache-2.0 license.
