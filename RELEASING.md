# Release checklist

The [Bloodwright CLI](https://www.npmjs.com/package/bloodwright) is available on npm. Verify the public tarball and run a clean installation before announcing a release.

1. Select the commit and check Linux CI. Run the three-engine verification and conformance commands from a fresh checkout. Check documented toolchain and browser versions.
2. Review reported limitations, license notices, changelog, and the difference between the pinned API inventory and implemented behavior.
3. Run secret scanning and inspect the source archive built from the committed HEAD by `python3 tools/package.py`. Exclude logs, credentials and browser binaries.
4. Test extraction and installation. A maintainer chooses the version, tag, release notes and distribution channels before publishing.

## Build the npm CLI

Use Apple Silicon macOS with Blood 0.0.24, Node 25.9.0, Rosetta and Docker with amd64 emulation. The build reads tracked runtime files from disk, including uncommitted changes. Use a clean checkout for distribution.

```sh
for arch in arm64 amd64; do
  docker build --platform linux/$arch -t bloodwright-build:$arch - < tools/npm/Dockerfile
done
node tools/npm/pack.mjs
./pw install
node tools/npm/smoke.mjs
# Requires the pinned upstream tree from ./pw inventory for its Chromium seccomp profile.
tools/npm/smoke-linux.sh
npm publish --dry-run --access public artifacts/bloodwright-0.1.1.tgz
```

The archive contains executables for macOS and glibc Linux on arm64 and x64. The Intel macOS cross-build requires full LTO. Linux builds use checksum-verified Blood archives and offline build containers. Browser tests require a host that permits Chromium sandboxing. Windows users need a Linux environment such as WSL2.

The installed CLI uses the shared Playwright browser cache by default. Set `PW_BROWSER_DIR` for both installation and execution to override it. The build does not publish to npm.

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
