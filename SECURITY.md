# Security

Run only trusted test files. Discovery imports their code before filtering. The driver has the filesystem and process access of its caller. Use a separate OS user or container for untrusted workloads. The browser profile is temporary. Do not pass real credentials or sensitive pages into public reproductions, logs or screenshots.

Report sensitive issues through [GitHub private vulnerability reporting](https://github.com/Thimorrow/playwright-blood/security/advisories/new). If that channel is unavailable, contact the maintainer through their GitHub profile. Keep technical details private until a fix is available.
