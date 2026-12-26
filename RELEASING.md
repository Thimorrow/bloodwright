# Release checklist

The [Bloodwright CLI](https://www.npmjs.com/package/bloodwright) is available on npm. Verify the public tarball and run a clean installation before announcing a release.

1. Select the commit and check Linux CI. Run the three-engine verification and conformance commands from a fresh checkout. Check documented toolchain and browser versions.
2. Review reported limitations, license notices, changelog, and the difference between the pinned API inventory and implemented behavior.
3. Run secret scanning and inspect the source archive built from the committed HEAD by `python3 tools/package.py`. Exclude logs, credentials and browser binaries.
4. Test extraction and installation. A maintainer chooses the version, tag, release notes and distribution channels before publishing.

## Check the committed source

Record `git rev-parse HEAD` and verify that `git status --short` is empty before packaging. The archive uses committed files only. Review [third-party material](THIRD_PARTY.md) and compare the included licenses and notices against the pinned sources.

```sh
python3 tools/package.py
stage="$(mktemp -d)"
unzip -q playwright-blood.zip -d "$stage"
cd "$stage/playwright-blood"
./pw install
node tools/browser-dom.mjs --check
./pw test --browser all examples/guest.spec.ts examples/import.spec.ts
```

Expect four cases per engine. Record failures, skips and browser builds separately. Linux CI covers Chromium. A passing example run does not replace `./pw verify` and `./pw conformance` on the release candidate. Keep the archive local until its contents, name and distribution have been approved.
