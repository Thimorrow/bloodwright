# Release checklist

The [Bloodwright CLI](https://www.npmjs.com/package/bloodwright) is available on npm. Verify the public tarball and run a clean installation before announcing a release.

1. Select the commit and check Linux CI. Run the three-engine verification and conformance commands from a fresh checkout. Check documented toolchain and browser versions.
2. Review reported limitations, license notices, changelog, and the difference between the pinned API inventory and implemented behavior.
3. Run secret scanning and inspect the source archive built from the committed HEAD by `python3 tools/package.py`. Exclude logs, credentials and browser binaries.
4. Test extraction and installation. A maintainer chooses the version, tag, release notes and distribution channels before publishing.

## Build the npm CLI

First copy the Windows build from the same revision into `artifacts/native/win32-x64` as described below. Use Apple Silicon macOS with Blood 0.0.26, Node 25.9.0, Rosetta and Docker with amd64 emulation. The build reads tracked runtime files from disk, including uncommitted changes. Use a clean checkout for distribution.

```sh
for arch in arm64 amd64; do
  docker build --platform linux/$arch -t bloodwright-build:$arch - < tools/npm/Dockerfile
done
node tools/npm/pack.mjs
./pw install
node tools/npm/smoke.mjs
# Requires the pinned upstream tree from ./pw inventory for its Chromium seccomp profile.
tools/npm/smoke-linux.sh
npm publish --dry-run --access public ./artifacts/bloodwright-0.2.0.tgz
```

The archive contains executables for macOS and glibc Linux on arm64 and x64. The Intel macOS cross-build requires full LTO. Linux builds use checksum-verified Blood archives and offline build containers. Browser tests require a host that permits Chromium sandboxing. The archive also includes Windows x64. Windows ARM64 is unsupported.

## Windows x64

Use x64 Node 25.9.0, Git for Windows, Blood 0.0.26, LLVM Clang 19 with lld-link, the Visual Studio 2022 C++ tools and the Windows SDK. Set `BLOOD_HOME` to the extracted compiler directory containing the license files. In an x64 developer prompt with Blood and LLVM on PATH, run the following from the repository root.

```bat
node tools\npm\build-windows.mjs
node tools\npm\pack.mjs
node tools\npm\smoke-windows.mjs
```

The Windows-only tarball is private and intended for local installation with npm. Transfer the three executables from `artifacts/native/win32-x64` to the same directory on the Mac for the combined build. Run the Windows smoke test on the combined tarball again before publication. Test machines need the x64 Visual C++ runtime. The Windows test host launches Node with a fixed bootstrap and passes test arguments as separate values. The browser adapter maps stdio to private browser pipes.

For a public commit on InstaBox, run `bash tools/windows/instabox.sh FULL_COMMIT_SHA` with an authenticated CLI. The CI job uses an InstaBox Linux controller and a disposable Windows Server 2025 guest. Configure the repository secret `INSTABOX_API_KEY` with machine read/write access, then set the repository variable `INSTABOX_WINDOWS_CI` to `true` to enable owner runs on main. The job never runs for pull requests. The setup script installs system software and is intended only for a fresh guest.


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

Both build hosts need curl and bsdtar to fetch and extract the checksum-pinned Windows curl distribution. For source tests on Windows, set `BLOOD_API_CURL` to the absolute path of its curl.exe. The installed CLI selects it automatically.

## Publish with GitHub Actions

Configure the npm trusted publisher for `bloodwright` with owner `Thimorrow`, repository `bloodwright`, workflow `publish.yml` and direct publishing enabled. No environment or npm token is needed. The publishing job runs on a GitHub-hosted runner. Linux CI continues to use its existing runner selection.

After testing the combined archive and publishing the GitHub release, run **Publish npm package** on `main`. Supply the stable version without the leading `v` and the SHA-256 of the tested tarball. The job downloads that asset and verifies its checksum before publishing with provenance. For 0.1.2 only, it adds the missing repository metadata to the pinned archive. Compare the installed files with the GitHub asset and confirm the registry's latest version.
