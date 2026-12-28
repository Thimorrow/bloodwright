# Installation conformance

Run from the repository root with Node 25.9.0, Blood 0.0.24, npm, Git and tar.
Use only the pinned reference and trusted test fixtures. The commands below
prepare the development dependencies and browser cache. The full Chromium build
is needed in addition to the headless shell installed by `./pw install`.

```sh
./pw inventory > /dev/null
./pw install --reference
./pw build
npm ci --prefix tools/installation --ignore-scripts --no-audit --no-fund
. tools/engines.sh
export PW_BROWSER_DIR="$PWD/.reference/browsers"
PLAYWRIGHT_BROWSERS_PATH="$PW_BROWSER_DIR" node bench/node_modules/playwright-core/cli.js install --no-shell chromium
node --test tools/reference-installation-test.mjs
python3 tools/conformance.py --browser chromium --workers 1 --timeout 30000 \
  --report installation-packages installation/playwright-packages-install-behavior.spec.ts
```

The spec host redirects the pinned installation specs' `./npmTest` import.
Each attempt owns a temporary project, home, package archives, package manager
caches and loopback browser mirror. The mirror streams tar archives from
`PW_BROWSER_DIR` (default `.reference/browsers`). The installer extracts into
a temporary directory and checks the completion marker before renaming it.
Non-isolated fixture readers may use the preinstalled builds. Installation
commands always target a disposable directory.

On macOS the archive writer omits AppleDouble metadata for Yarn Classic.
Use the full Chromium build in the same mirror directory as the headless
shell, even when Chrome is available in a separate user cache.

The tarballs are private, single-platform Bloodwright compatibility packages.
They use the reference API names and version so peer dependencies and unchanged
imports resolve locally. The core contains the current client, native driver
and API binary. The test CLI runs the current native runner and project host.
Package sizes measure this layout only. The release packaging process in
`tools/npm` builds a separate multi-platform distribution.

npm, pnpm and Yarn install offline from local files. The browser packages run
their own Bloodwright install hook under npm. The development tools have their
lifecycle scripts removed. The pinned plugin is compiled locally from its
TypeScript source. The fixture accepts a limited command vocabulary and never
falls back to fetching an unavailable package or running a global install.
Keep the reference tree clean. The harness is for trusted code and does not
sandbox the specs themselves.

A local mirror run measures package resolution, extraction, reuse, launch and
test execution. It provides no evidence for public CDN routing, proxy failover
or upstream bundle composition. The Chromium project label refers to the outer
runner. Inner specs can launch all three browser engines. When selecting cases
with `--filter`, report them separately from complete files.

The npx fixture opts into an offline install in its own temporary npm cache.
It supplies a local tarball via `--package` and never modifies a global prefix.
The private `lib/coreBundle` entry exposes a small out-of-process driver for
the installation checks. It owns the native browser processes and supports
launch, context and page creation, page evaluation, waits and cleanup.

For Firefox and WebKit the installer checks host dependencies with a sandboxed
launch and a fresh page. The disposable install discards validation markers
from the mirror and writes its own only after a successful probe. Setting
`PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS=1` defers validation until launch.
A custom executable does not update the marker for a packaged browser.

## Local downloads and CLI checks

The compatibility installer accepts a loopback mirror through
`PLAYWRIGHT_DOWNLOAD_HOST`. It checks each redirect, limits archive size to
1 GiB and retries failed transfers up to five times. Run
`node --test tools/installation/download.test.mjs` to exercise partial
responses, connection timeouts and redirects. A successful transfer alone
does not install a browser. The extracted build needs its completion marker.

The private CLI uses the pinned component testing templates for
`init-skills --loop agents`. It refuses to overwrite an existing skill.
The codegen fixture can use a fresh, empty temporary profile with
`--user-data-dir`. Allow at least 90 seconds for the complete CLI spec,
which records four browser sessions before capturing screenshots.

## Public browser downloads

The compatibility workspace uses its own loopback tar mirror by default.
Set `BLOOD_INSTALL_PUBLIC_DOWNLOADS=1` on the conformance process to enable
the pinned CDN, local HTTPS proxy and forwarding ZIP mirror cases. Package
manager installs remain offline. The forwarding mirror in the original
spec itself fetches from the internet, so leave that spec out of offline runs.

Set `PW_BROWSER_DIR` to a trusted cache containing all five matching builds,
including full Chrome for Testing. The fixture checks the marker before
downloading. The ZIP installer takes filenames and modes from that cache,
compares regular files byte for byte and validates symlink targets. It writes
the downloaded bytes to a temporary directory, then publishes the completed
tree with a rename. Missing files, extra files, changed bytes and links
outside the build prevent installation. Use an unmodified cache.

Chrome for Testing uses its own versioned path. The other builds rotate
through Playwright's three CDN origins. The fixture applies the pinned
failover host substitutions and checks redirect destinations on each hop.
TLS verification stays enabled. A transfer success in the debug log only
confirms the HTTP transfer. Check the original installation and launch
assertions separately. The network-enabled child has a 20-minute limit.
Pass `--timeout 1250000` to the outer runner to leave time for installation
and browser launch. Public CDN and proxy installs stream at most two archives
concurrently. Local forwarding mirrors run sequentially. Installers sharing
a cache wait up to two minutes for the current lock holder.

## Electron installation

The installation suite pins Electron 42.3.3 independently of the version
used by the library suite. Run `node tools/installation/prepare-electron.mjs`
once with network access. The installer stores npm packages and the verified
platform archive under `.reference/electron-install`. The tests use copies
of these caches in isolated workspaces and launch sandboxed Electron with
fresh temporary profiles. On Linux the tests need a display.

```sh
python3 tools/conformance.py --browser chromium --workers 1 --timeout 80000 \
  --report electron-install installation/playwright-electron-should-work.spec.ts
```
