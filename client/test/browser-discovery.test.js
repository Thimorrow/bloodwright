import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { _browserExecutablePathForTest } from '../browser-types.js';

const repoRoot = resolve(import.meta.dirname, '../..');
// Tests replace PATH, but the shell script still needs uname.
const systemPath = process.env.PATH;
const enginesScript = join(repoRoot, 'tools/engines.sh');

const isMac = process.platform === 'darwin';
const isArm = process.arch === 'arm64';
const hostShellPlat = isMac ? (isArm ? 'mac-arm64' : 'mac-x64') : (isArm ? 'linux-arm64' : 'linux64');
const hostShellRel = `chrome-headless-shell-${hostShellPlat}/chrome-headless-shell`;
const hostFullRel = isMac
  ? `chrome-${hostShellPlat}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`
  : `chrome-${hostShellPlat}/chrome`;
const hostFirefoxRel = isMac ? 'firefox/Nightly.app/Contents/MacOS/firefox' : 'firefox/firefox';
const hostFfmpegRel = isMac ? 'ffmpeg-mac' : 'ffmpeg-linux';
const foreignShellRel = isMac
  ? 'chrome-headless-shell-linux64/chrome-headless-shell'
  : 'chrome-headless-shell-mac-arm64/chrome-headless-shell';
const foreignFullRel = isMac
  ? 'chrome-linux64/chrome'
  : 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const foreignFirefoxRel = isMac ? 'firefox/firefox' : 'firefox/Nightly.app/Contents/MacOS/firefox';
const foreignFfmpegRel = isMac ? 'ffmpeg-linux' : 'ffmpeg-mac';

const ENV_KEYS = [
  'CHROMIUM',
  'CHROMIUM_HEADED',
  'BLOOD_CHROMIUM_FULL',
  'FIREFOX',
  'WEBKIT',
  'BLOOD_FFMPEG',
  'BLOOD_BROWSER',
  'PW_BROWSER_DIR',
  'PLAYWRIGHT_BROWSERS_PATH',
  'XDG_CACHE_HOME',
  'HOME',
  'PATH',
];

function makeExec(root, relPath, mode = 0o755) {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, '#!/bin/sh\nexit 0\n');
  chmodSync(full, mode);
  return full;
}

function withEnv(t, overrides) {
  const saved = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    if (Object.hasOwn(overrides, key)) {
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    } else if (key !== 'PATH') {
      delete process.env[key];
    }
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function emptyIsolate(t, prefix) {
  // The shell reports the physical path of a symlinked macOS temp directory.
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'cwd');
  const repoBrowserDir = join(cwd, '.reference/browsers');
  const pwDir = join(base, 'pw-dir');
  const pwPath = join(base, 'pw-path');
  const xdg = join(base, 'xdg');
  const home = join(base, 'home');
  const emptyBin = join(base, 'bin');
  const osCache = isMac ? join(home, 'Library', 'Caches', 'ms-playwright') : join(xdg, 'ms-playwright');
  for (const dir of [cwd, pwDir, pwPath, xdg, home, emptyBin]) mkdirSync(dir, { recursive: true });
  const resolveBrowser = (engine, headed = false) =>
    _browserExecutablePathForTest(engine, headed, { repoBrowserDir });
  return { base, cwd, repoBrowserDir, pwDir, pwPath, xdg, home, osCache, emptyBin, resolveBrowser };
}

function sourceEngines(cwd, envOverrides) {
  const env = { PATH: systemPath };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value !== undefined) env[key] = value;
  }
  const script = [
    '. "$1"',
    'printf "CHROMIUM=%s\\n" "${CHROMIUM:-}"',
    'printf "CHROMIUM_HEADED=%s\\n" "${CHROMIUM_HEADED:-}"',
    'printf "BLOOD_CHROMIUM_FULL=%s\\n" "${BLOOD_CHROMIUM_FULL:-}"',
    'printf "FIREFOX=%s\\n" "${FIREFOX:-}"',
    'printf "WEBKIT=%s\\n" "${WEBKIT:-}"',
    'printf "BLOOD_FFMPEG=%s\\n" "${BLOOD_FFMPEG:-}"',
    'printf "PLAYWRIGHT_BROWSERS_PATH=%s\\n" "${PLAYWRIGHT_BROWSERS_PATH:-}"',
    'printf "PW_BROWSER_DIR=%s\\n" "${PW_BROWSER_DIR:-}"',
  ].join('\n');
  const result = spawnSync('/bin/sh', ['-eu', '-c', script, 'sh', enginesScript], {
    cwd,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `engines.sh failed (status=${result.status}): ${result.stderr}`);
  const vars = {};
  for (const line of result.stdout.trimEnd().split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) vars[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return vars;
}

test('explicit engine env vars take precedence over cache roots', t => {
  const { pwDir, xdg, home, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-env-');
  makeExec(pwDir, `chromium_headless_shell-1260/${hostShellRel}`);
  makeExec(pwDir, `chromium-1260/${hostFullRel}`);
  makeExec(pwDir, `firefox-1589/${hostFirefoxRel}`);
  makeExec(pwDir, 'webkit-2413/pw_run.sh');

  const explicitChromium = makeExec(pwDir, 'custom/chrome');
  const explicitHeaded = makeExec(pwDir, 'custom/chrome-full');
  const explicitFirefox = makeExec(pwDir, 'custom/firefox');
  const explicitWebkit = makeExec(pwDir, 'custom/webkit');

  withEnv(t, {
    CHROMIUM: explicitChromium,
    CHROMIUM_HEADED: explicitHeaded,
    FIREFOX: explicitFirefox,
    WEBKIT: explicitWebkit,
    PW_BROWSER_DIR: pwDir,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });

  assert.equal(resolveBrowser('chromium'), explicitChromium);
  assert.equal(resolveBrowser('chromium', true), explicitHeaded);
  assert.equal(resolveBrowser('firefox'), explicitFirefox);
  assert.equal(resolveBrowser('webkit'), explicitWebkit);

  delete process.env.CHROMIUM_HEADED;
  process.env.BLOOD_CHROMIUM_FULL = explicitHeaded;
  assert.equal(resolveBrowser('chromium', true), explicitHeaded);
});

test('pinned revision wins across cache roots over fallback revisions', t => {
  const { pwDir, pwPath, xdg, home, osCache, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-pinned-');
  // Higher revision in PW_BROWSER_DIR, pinned revision in PLAYWRIGHT_BROWSERS_PATH.
  makeExec(pwDir, 'webkit-2999/pw_run.sh');
  const pinnedWebkit = makeExec(pwPath, 'webkit-2413/pw_run.sh');

  // Older revision in PLAYWRIGHT_BROWSERS_PATH, pinned revision in OS cache.
  makeExec(pwPath, `firefox-1555/${hostFirefoxRel}`);
  const pinnedFirefox = makeExec(osCache, `firefox-1589/${hostFirefoxRel}`);

  withEnv(t, {
    PW_BROWSER_DIR: pwDir,
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });

  assert.equal(resolveBrowser('webkit'), pinnedWebkit);
  assert.equal(resolveBrowser('firefox'), pinnedFirefox);
});

test('fallback selects highest numeric revision and ignores invalid or non-executable entries', t => {
  const { pwPath, xdg, home, osCache, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-num-');

  // Numeric sort: 2370 > 2200 > 999 (lexicographic sort would wrongly pick 999).
  makeExec(pwPath, 'webkit-999/pw_run.sh');
  makeExec(pwPath, 'webkit-2200/pw_run.sh');
  const bestWebkit = makeExec(pwPath, 'webkit-2370/pw_run.sh');
  // Ignored entries: higher number but non-executable, or malformed dir name.
  makeExec(pwPath, 'webkit-9999/pw_run.sh', 0o644);
  makeExec(pwPath, 'webkit-9999-old/pw_run.sh');
  makeExec(pwPath, 'webkit-abc/pw_run.sh');
  mkdirSync(join(pwPath, 'webkit-8888'), { recursive: true });
  mkdirSync(join(pwPath, 'webkit-7777/pw_run.sh'), { recursive: true });

  // OS cache fallback when PLAYWRIGHT_BROWSERS_PATH has no firefox.
  makeExec(osCache, `firefox-900/${hostFirefoxRel}`);
  const bestFirefox = makeExec(osCache, `firefox-1555/${hostFirefoxRel}`);

  withEnv(t, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(resolveBrowser('webkit'), bestWebkit);
  assert.equal(resolveBrowser('firefox'), bestFirefox);

  // PLAYWRIGHT_BROWSERS_PATH=0 must be ignored so discovery reaches the OS cache.
  process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
  assert.equal(resolveBrowser('firefox'), bestFirefox);
});

test('fallback supports root precedence and host Chromium layouts', t => {
  const { pwPath, repoBrowserDir, xdg, home, osCache, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-chrome-');

  // Root precedence: PLAYWRIGHT_BROWSERS_PATH fallback wins over repo-local and OS cache fallback.
  const pathWebkit = makeExec(pwPath, 'webkit-2200/pw_run.sh');
  makeExec(repoBrowserDir, 'webkit-2300/pw_run.sh');
  makeExec(osCache, 'webkit-2370/pw_run.sh');

  withEnv(t, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(resolveBrowser('webkit'), pathWebkit);

  // Full Chromium fallback works when headless shell is absent (including legacy chrome-linux on Linux).
  if (!isMac) {
    const fullLinux = makeExec(osCache, 'chromium-1240/chrome-linux/chrome');
    assert.equal(resolveBrowser('chromium'), fullLinux);
    assert.equal(resolveBrowser('chromium', true), fullLinux);
  }

  const fullHost = makeExec(osCache, `chromium-1248/${hostFullRel}`);
  assert.equal(resolveBrowser('chromium'), fullHost);
  assert.equal(resolveBrowser('chromium', true), fullHost);

  const shellBin = makeExec(osCache, `chromium_headless_shell-1248/${hostShellRel}`);
  assert.equal(resolveBrowser('chromium'), shellBin);
  assert.equal(resolveBrowser('chromium', true), fullHost);
});

test('automatic discovery ignores foreign-OS binaries in shared caches', t => {
  const { cwd, pwDir, xdg, home, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-foreign-');
  // Put pinned foreign-OS builds in PW_BROWSER_DIR.
  makeExec(pwDir, `chromium_headless_shell-1260/${foreignShellRel}`);
  makeExec(pwDir, `chromium-1260/${foreignFullRel}`);
  makeExec(pwDir, `firefox-1589/${foreignFirefoxRel}`);
  makeExec(pwDir, `ffmpeg-1013/${foreignFfmpegRel}`);

  const pathChromium = makeExec(emptyBin, 'chromium');
  withEnv(t, {
    PW_BROWSER_DIR: pwDir,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });

  // Foreign pinned shell must not override native PATH chromium or native fallback.
  assert.equal(resolveBrowser('chromium'), pathChromium);
  assert.equal(resolveBrowser('firefox'), '');
  assert.throws(() => resolveBrowser('chromium', true), /Headed mode requires the full Chromium build/);

  const shEmpty = sourceEngines(cwd, {
    PW_BROWSER_DIR: pwDir,
    XDG_CACHE_HOME: xdg,
    HOME: home,
  });
  assert.equal(shEmpty.CHROMIUM, '');
  assert.equal(shEmpty.BLOOD_CHROMIUM_FULL, '');
  assert.equal(shEmpty.FIREFOX, '');
  assert.equal(shEmpty.BLOOD_FFMPEG, '');

  // Once native fallback builds exist, they win over the foreign pinned builds.
  const nativeShell = makeExec(pwDir, `chromium_headless_shell-1248/${hostShellRel}`);
  const nativeFull = makeExec(pwDir, `chromium-1248/${hostFullRel}`);
  const nativeFirefox = makeExec(pwDir, `firefox-1555/${hostFirefoxRel}`);
  const nativeFfmpeg = makeExec(pwDir, `ffmpeg-1012/${hostFfmpegRel}`);
  assert.equal(resolveBrowser('chromium'), nativeShell);
  assert.equal(resolveBrowser('chromium', true), nativeFull);
  assert.equal(resolveBrowser('firefox'), nativeFirefox);

  const shNative = sourceEngines(cwd, {
    PW_BROWSER_DIR: pwDir,
    XDG_CACHE_HOME: xdg,
    HOME: home,
  });
  assert.equal(shNative.CHROMIUM, nativeShell);
  assert.equal(shNative.BLOOD_CHROMIUM_FULL, nativeFull);
  assert.equal(shNative.FIREFOX, nativeFirefox);
  assert.equal(shNative.BLOOD_FFMPEG, nativeFfmpeg);
});

test('chromium falls back to PATH only after cache roots and returns empty when missing', t => {
  const { xdg, home, emptyBin, resolveBrowser } = emptyIsolate(t, 'bw-disc-path-');
  withEnv(t, {
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(resolveBrowser('chromium'), '');
  assert.equal(resolveBrowser('firefox'), '');
  assert.equal(resolveBrowser('webkit'), '');
  assert.throws(() => resolveBrowser('chromium', true), /Headed mode requires the full Chromium build/);

  const pathChromium = makeExec(emptyBin, 'chromium');
  assert.equal(resolveBrowser('chromium'), pathChromium);
});

test('tools/engines.sh works under POSIX /bin/sh with pinned CI precedence and fallback discovery', t => {
  const { cwd, pwDir, pwPath, xdg, home, osCache } = emptyIsolate(t, 'bw-disc-sh-');

  // Case 1: PW_BROWSER_DIR contains pinned builds (CI contract).
  const ciShell = makeExec(pwDir, `chromium_headless_shell-1260/${hostShellRel}`);
  const ciFull = makeExec(pwDir, `chromium-1260/${hostFullRel}`);
  const ciFf = makeExec(pwDir, `firefox-1589/${hostFirefoxRel}`);
  const ciWk = makeExec(pwDir, 'webkit-2413/pw_run.sh');
  const ciFfmpeg = makeExec(pwDir, `ffmpeg-1013/${hostFfmpegRel}`);

  // Distractors in OS cache.
  makeExec(osCache, `chromium_headless_shell-1248/${hostShellRel}`);
  makeExec(osCache, 'webkit-2370/pw_run.sh');

  const ciVars = sourceEngines(cwd, {
    PW_BROWSER_DIR: pwDir,
    XDG_CACHE_HOME: xdg,
    HOME: home,
  });
  assert.equal(ciVars.CHROMIUM, ciShell);
  assert.equal(ciVars.BLOOD_CHROMIUM_FULL, ciFull);
  assert.equal(ciVars.CHROMIUM_HEADED, ciFull);
  assert.equal(ciVars.FIREFOX, ciFf);
  assert.equal(ciVars.WEBKIT, ciWk);
  assert.equal(ciVars.BLOOD_FFMPEG, ciFfmpeg);
  assert.ok(ciVars.CHROMIUM.startsWith(pwDir + '/'));
  assert.ok(ciVars.FIREFOX.startsWith(pwDir + '/'));

  // Case 2: PLAYWRIGHT_BROWSERS_PATH is searched before .reference/browsers when PW_BROWSER_DIR is unset.
  const localRef = join(cwd, '.reference/browsers');
  makeExec(localRef, 'webkit-2100/pw_run.sh');
  const envWk = makeExec(pwPath, 'webkit-2370/pw_run.sh');
  makeExec(pwPath, 'webkit-999/pw_run.sh');
  makeExec(pwPath, 'webkit-9999/pw_run.sh', 0o644);
  makeExec(pwPath, 'webkit-bad/pw_run.sh');
  const envShell = makeExec(pwPath, `chromium_headless_shell-1248/${hostShellRel}`);
  const envFull = makeExec(pwPath, `chromium-1248/${hostFullRel}`);
  const envFf = makeExec(pwPath, `firefox-1555/${hostFirefoxRel}`);
  const envFfmpeg = makeExec(pwPath, `ffmpeg-1013/${hostFfmpegRel}`);

  const fbVars = sourceEngines(cwd, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
  });
  assert.equal(fbVars.CHROMIUM, envShell);
  assert.equal(fbVars.BLOOD_CHROMIUM_FULL, envFull);
  assert.equal(fbVars.CHROMIUM_HEADED, envFull);
  assert.equal(fbVars.FIREFOX, envFf);
  assert.equal(fbVars.WEBKIT, envWk);
  assert.equal(fbVars.BLOOD_FFMPEG, envFfmpeg);

  // Case 3: Pinned revision in .reference/browsers wins over fallback revision in PLAYWRIGHT_BROWSERS_PATH.
  const pinnedLocalWk = makeExec(localRef, 'webkit-2413/pw_run.sh');
  const pinnedWinsVars = sourceEngines(cwd, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
  });
  assert.equal(pinnedWinsVars.WEBKIT, pinnedLocalWk);
});

test('tools/engines.sh handles paths with spaces and falls back to full Chromium when shell is absent', t => {
  const { base, cwd, home } = emptyIsolate(t, 'bw-disc-space-');
  const spaced = join(base, 'cache with spaces');
  const full = makeExec(spaced, `chromium-1248/${hostFullRel}`);
  const vars = sourceEngines(cwd, {
    PLAYWRIGHT_BROWSERS_PATH: spaced,
    HOME: home,
  });
  assert.equal(vars.CHROMIUM, full);
  assert.equal(vars.BLOOD_CHROMIUM_FULL, full);
  assert.equal(vars.CHROMIUM_HEADED, full);
});
