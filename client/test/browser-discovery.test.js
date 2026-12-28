import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { browserExecutablePath } from '../browser-types.js';

const repoRoot = resolve(import.meta.dirname, '../..');
const enginesScript = join(repoRoot, 'tools/engines.sh');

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
  const base = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'cwd');
  const pwDir = join(base, 'pw-dir');
  const pwPath = join(base, 'pw-path');
  const xdg = join(base, 'xdg');
  const home = join(base, 'home');
  const emptyBin = join(base, 'bin');
  for (const dir of [cwd, pwDir, pwPath, xdg, home, emptyBin]) mkdirSync(dir, { recursive: true });
  return { base, cwd, pwDir, pwPath, xdg, home, emptyBin };
}

function sourceEngines(cwd, envOverrides) {
  const env = { PATH: process.env.PATH };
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
  const { pwDir, xdg, home, emptyBin } = emptyIsolate(t, 'bw-disc-env-');
  makeExec(pwDir, 'chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell');
  makeExec(pwDir, 'chromium-1260/chrome-linux64/chrome');
  makeExec(pwDir, 'firefox-1589/firefox/firefox');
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

  assert.equal(browserExecutablePath('chromium'), explicitChromium);
  assert.equal(browserExecutablePath('chromium', true), explicitHeaded);
  assert.equal(browserExecutablePath('firefox'), explicitFirefox);
  assert.equal(browserExecutablePath('webkit'), explicitWebkit);

  delete process.env.CHROMIUM_HEADED;
  process.env.BLOOD_CHROMIUM_FULL = explicitHeaded;
  assert.equal(browserExecutablePath('chromium', true), explicitHeaded);
});

test('pinned revision wins across cache roots over fallback revisions', t => {
  const { pwDir, pwPath, xdg, home, emptyBin } = emptyIsolate(t, 'bw-disc-pinned-');
  // Higher revision in PW_BROWSER_DIR, pinned revision in PLAYWRIGHT_BROWSERS_PATH.
  makeExec(pwDir, 'webkit-2999/pw_run.sh');
  const pinnedWebkit = makeExec(pwPath, 'webkit-2413/pw_run.sh');

  // Older revision in PLAYWRIGHT_BROWSERS_PATH, pinned revision in XDG_CACHE_HOME/ms-playwright.
  makeExec(pwPath, 'firefox-1555/firefox/firefox');
  const pinnedFirefox = makeExec(join(xdg, 'ms-playwright'), 'firefox-1589/firefox/firefox');

  withEnv(t, {
    PW_BROWSER_DIR: pwDir,
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });

  assert.equal(browserExecutablePath('webkit'), pinnedWebkit);
  assert.equal(browserExecutablePath('firefox'), pinnedFirefox);
});

test('fallback selects highest numeric revision and ignores invalid or non-executable entries', t => {
  const { pwPath, xdg, home, emptyBin } = emptyIsolate(t, 'bw-disc-num-');
  const cache = join(xdg, 'ms-playwright');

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

  // XDG_CACHE_HOME/ms-playwright fallback when PLAYWRIGHT_BROWSERS_PATH has no firefox.
  makeExec(cache, 'firefox-900/firefox/firefox');
  const bestFirefox = makeExec(cache, 'firefox-1555/firefox/firefox');

  // PLAYWRIGHT_BROWSERS_PATH=0 must be ignored so discovery reaches XDG_CACHE_HOME.
  withEnv(t, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(browserExecutablePath('webkit'), bestWebkit);
  assert.equal(browserExecutablePath('firefox'), bestFirefox);

  // PLAYWRIGHT_BROWSERS_PATH=0 must be ignored so discovery reaches XDG_CACHE_HOME.
  process.env.PLAYWRIGHT_BROWSERS_PATH = '0';
  assert.equal(browserExecutablePath('firefox'), bestFirefox);
});

test('fallback supports root precedence and chromium-linux64 / chrome-linux layouts', t => {
  const { pwPath, xdg, home, emptyBin } = emptyIsolate(t, 'bw-disc-chrome-');
  const cache = join(xdg, 'ms-playwright');

  // Root precedence: PLAYWRIGHT_BROWSERS_PATH fallback wins over XDG_CACHE_HOME fallback.
  const pathWebkit = makeExec(pwPath, 'webkit-2200/pw_run.sh');
  makeExec(cache, 'webkit-2370/pw_run.sh');

  // Headless shell preferred over full Chromium; full Chromium fallback supports chrome-linux64 and chrome-linux.
  const fullLinux = makeExec(cache, 'chromium-1240/chrome-linux/chrome');
  withEnv(t, {
    PLAYWRIGHT_BROWSERS_PATH: pwPath,
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(browserExecutablePath('webkit'), pathWebkit);
  assert.equal(browserExecutablePath('chromium'), fullLinux);
  assert.equal(browserExecutablePath('chromium', true), fullLinux);

  const fullLinux64 = makeExec(cache, 'chromium-1248/chrome-linux64/chrome');
  assert.equal(browserExecutablePath('chromium'), fullLinux64);
  assert.equal(browserExecutablePath('chromium', true), fullLinux64);

  const shellBin = makeExec(cache, 'chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell');
  assert.equal(browserExecutablePath('chromium'), shellBin);
  assert.equal(browserExecutablePath('chromium', true), fullLinux64);
});

test('chromium falls back to PATH only after cache roots and returns empty when missing', t => {
  const { xdg, home, emptyBin } = emptyIsolate(t, 'bw-disc-path-');
  withEnv(t, {
    XDG_CACHE_HOME: xdg,
    HOME: home,
    PATH: emptyBin,
  });
  assert.equal(browserExecutablePath('chromium'), '');
  assert.equal(browserExecutablePath('firefox'), '');
  assert.equal(browserExecutablePath('webkit'), '');
  assert.throws(() => browserExecutablePath('chromium', true), /Headed mode requires the full Chromium build/);

  const pathChromium = makeExec(emptyBin, 'chromium');
  assert.equal(browserExecutablePath('chromium'), pathChromium);
});

test('tools/engines.sh works under POSIX /bin/sh with pinned CI precedence and fallback discovery', t => {
  const { cwd, pwDir, pwPath, xdg, home } = emptyIsolate(t, 'bw-disc-sh-');
  const cache = join(xdg, 'ms-playwright');

  // Case 1: PW_BROWSER_DIR contains pinned builds (CI contract).
  const ciShell = makeExec(pwDir, 'chromium_headless_shell-1260/chrome-headless-shell-linux64/chrome-headless-shell');
  const ciFull = makeExec(pwDir, 'chromium-1260/chrome-linux64/chrome');
  const ciFf = makeExec(pwDir, 'firefox-1589/firefox/firefox');
  const ciWk = makeExec(pwDir, 'webkit-2413/pw_run.sh');
  const ciFfmpeg = makeExec(pwDir, 'ffmpeg-1013/ffmpeg-linux');

  // Distractors in XDG cache.
  makeExec(cache, 'chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell');
  makeExec(cache, 'webkit-2370/pw_run.sh');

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
  const envShell = makeExec(pwPath, 'chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell');
  const envFull = makeExec(pwPath, 'chromium-1248/chrome-linux64/chrome');
  const envFf = makeExec(pwPath, 'firefox-1555/firefox/firefox');
  const envFfmpeg = makeExec(pwPath, 'ffmpeg-1013/ffmpeg-linux');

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
  const full = makeExec(spaced, 'chromium-1248/chrome-linux/chrome');
  const vars = sourceEngines(cwd, {
    PLAYWRIGHT_BROWSERS_PATH: spaced,
    HOME: home,
  });
  assert.equal(vars.CHROMIUM, full);
  assert.equal(vars.BLOOD_CHROMIUM_FULL, full);
  assert.equal(vars.CHROMIUM_HEADED, full);
});
