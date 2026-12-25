# Release checklist

There is no published npm package or automated release job. The repository is the development distribution.

1. Select the commit and check Linux CI. Run the three-engine verification and conformance commands from a fresh checkout. Check documented toolchain and browser versions.
2. Review reported limitations, license notices, changelog, and the difference between the pinned API inventory and implemented behavior.
3. Run secret scanning and inspect the source archive built from the committed HEAD by `python3 tools/package.py`. Exclude logs, credentials and browser binaries.
4. Test extraction and installation. A maintainer chooses the version, tag, release notes and distribution channels before publishing.
