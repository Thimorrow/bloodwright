# Security

Run only trusted test files. Discovery imports their code before filtering. The driver has the filesystem and process access of its caller. Use a separate OS user or container for untrusted workloads. The browser profile is temporary. `launchPersistentContext` accepts only profiles inside the temporary directory. A remote debugging port gives every local process full control of that browser, so open one only for synthetic test data. `connectOverCDP` accepts only a loopback address with an explicit port and never searches for browsers. Do not pass real credentials or sensitive pages into public reproductions, logs or screenshots.

MCP clients can interact with a browser and receive untrusted page content. The optional `--origin` mode allows explicit navigation to a local app and returns snapshots inline. A page may still redirect or make network requests. Use only synthetic data. Keep traces, screenshots, saved profiles and generated scripts private.

Use [GitHub private vulnerability reporting](https://github.com/Thimorrow/bloodwright/security/advisories/new) when available. Otherwise use an established private channel with the maintainer. Include the commit, platform, browser build and a minimal synthetic reproduction. Keep technical details private until a fix is available.
