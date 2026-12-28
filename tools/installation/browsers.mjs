// Offline by default. Online ZIPs must match the pinned local build.
import { allowedEndpoint, archiveURLs, installVerifiedZip } from './browser-archives.mjs';
import { download as fetchArchive } from './download.mjs';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';

export const builds = { chromium:1260, 'chromium-headless-shell':1260, ffmpeg:1013, firefox:1589, webkit:2413 };
export const directory = name => name.replaceAll('-', '_') + '-' + builds[name];
const engines = ['chromium', 'firefox', 'webkit'];
const env = process.env;

export function cache() {
  const path = env.PLAYWRIGHT_BROWSERS_PATH;
  return path === '0' ? join(import.meta.dirname, '.local-browsers') : resolve(path || '.browsers');
}

export function configure() {
  const root = cache();
  const platform = process.platform === 'darwin' ? 'mac-' + process.arch : process.arch === 'arm64' ? 'linux-arm64' : 'linux64';
  env.CHROMIUM = join(root, directory('chromium-headless-shell'), 'chrome-headless-shell-' + platform, 'chrome-headless-shell');
  env.FIREFOX = join(root, directory('firefox'), 'firefox', process.platform === 'darwin' ? 'Nightly.app/Contents/MacOS/firefox' : 'firefox');
  env.WEBKIT = join(root, directory('webkit'), 'pw_run.sh');
  env.BLOOD_FFMPEG = join(root, directory('ffmpeg'), process.platform === 'darwin' ? 'ffmpeg-mac' : 'ffmpeg-linux');
  env.BLOOD_DRIVER = join(import.meta.dirname, 'form-test');
  env.BLOOD_API_DRIVER = join(import.meta.dirname, 'api');
}

// A successful sandboxed launch exercises the native loader and the
// browser process. Only cache that result in disposable fixture installs.
export async function validateHost(name, probe) {
  if (name !== 'firefox' && name !== 'webkit') return;
  const marker = join(cache(), directory(name), 'DEPENDENCIES_VALIDATED');
  if (existsSync(marker)) return;
  if (/^(1|true|yes)$/i.test(env.PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS)) {
    console.error('Skipping host requirements validation logic because PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS is set');
    return;
  }
  if (env.DEBUG?.split(/[,\s]+/).includes('pw:install'))
    console.error('validating host requirements for "' + name + '"');
  await probe();
  if (env.BLOOD_INSTALL_WORKSPACE && cache().startsWith(env.BLOOD_INSTALL_WORKSPACE + '/'))
    writeFileSync(marker, '', {mode:0o600});
}

async function download(name, root, noProgress) {
  const dest = join(root, directory(name));
  if (existsSync(join(dest, 'INSTALLATION_COMPLETE'))) return;
  const mirror = env.PLAYWRIGHT_DOWNLOAD_HOST || env.BLOOD_BROWSER_MIRROR;
  if (!mirror) throw Error('A local browser mirror is required');
  const stage = mkdtempSync(join(root, '.download-'));
  try {
    const reference = env.BLOOD_BROWSER_REFERENCE;
    const archive = stage + (reference ? '.zip' : '.tar');
    const label = name === 'chromium' ? 'Chrome for Testing' : name;
    const title = label + ' (playwright ' + name + ' v' + builds[name] + ')';
    try {
      if (reference) {
        const baseline = join(reference, directory(name));
        if (!existsSync(join(baseline, 'INSTALLATION_COMPLETE')))
          throw Error('Missing reference build: ' + directory(name));
        const {ZipArchive} = await import('./client/har-zip.js');
        const urls = archiveURLs(name, builds[name], env);
        const local = !!env.PLAYWRIGHT_DOWNLOAD_HOST;
        await fetchArchive(urls, archive, {
          loopbackOnly:local, title, noProgress,
          allowEndpoint:local ? url => url.origin === new URL(mirror).origin : allowedEndpoint,
          proxy:env.HTTPS_PROXY || '',
        });
        await installVerifiedZip(await ZipArchive.open(archive), baseline, stage);
      } else {
        // bsdtar may finish before the HTTP stream delivers the final padding.
        await fetchArchive(mirror + '/' + directory(name), archive, {loopbackOnly:true, noProgress, title});
        // Only the private workspace server produces trusted tar archives.
        if (env.PLAYWRIGHT_DOWNLOAD_HOST) throw Error('A custom ZIP mirror requires a reference browser');
        const tar = spawn('tar', ['-xf', archive, '-C', stage], {stdio:['ignore','ignore','inherit']});
        if ((await once(tar, 'close'))[0] !== 0 || !existsSync(join(stage, 'INSTALLATION_COMPLETE')))
          throw Error('Incomplete archive for ' + name);
      }
    } finally { rmSync(archive, {force:true}); }
    // Host validation belongs to this machine, never to the mirror.
    rmSync(join(stage, "DEPENDENCIES_VALIDATED"), {force:true});
    renameSync(stage, dest);
    console.log('Bloodwright (playwright ' + name + ' v' + builds[name] + ') downloaded to ' + dest);
  } finally { rmSync(stage, {recursive:true, force:true}); }
}

export async function install(args, lifecycle = false) {
  if (lifecycle && /^(1|true|yes)$/i.test(env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD)) {
    console.log('Skipping browsers download because PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set');
    return;
  }
  const names = args.filter(arg => !arg.startsWith('-'));
  const flags = ['--no-shell', '--only-shell', '--no-remove', '--no-progress'];
  if (args.some(arg => !flags.includes(arg) && ![...engines, 'ffmpeg'].includes(arg)))
    throw Error('Unsupported install arguments: ' + args.join(' '));
  const wanted = new Set(names.length ? names : engines);
  if (wanted.has('chromium')) {
    if (!args.includes('--no-shell')) wanted.add('chromium-headless-shell');
    if (args.includes('--only-shell')) wanted.delete('chromium');
    wanted.add('ffmpeg');
  }
  const root = cache();
  mkdirSync(root, {recursive:true});
  const lock = join(root, '__dirlock');
  // npm may run several browser package installers in parallel. Give a
  // sibling time to stream and extract a full build before taking the lock.
  const lockDeadline = performance.now() + 120000;
  for (;;) {
    try { mkdirSync(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || performance.now() >= lockDeadline)
        throw Error(error.message + '\nSet PLAYWRIGHT_BROWSERS_PATH to a writable directory.');
      await delay(50);
    }
  }
  try {
    if (!args.includes('--no-remove')) {
      for (const entry of readdirSync(root)) {
        const match = /^(chromium|chromium_headless_shell|firefox|webkit|ffmpeg)-(\d+)$/.exec(entry);
        if (match && entry !== directory(match[1].replaceAll('_', '-'))) {
          console.log('Removing unused browser ' + entry);
          rmSync(join(root, entry), {recursive:true});
        }
      }
    }
    const pending = [...wanted];
    async function consume() {
      while (pending.length)
        await download(pending.shift(), root, args.includes('--no-progress'));
    }
    // Public archives have independent staging paths. Bound concurrent
    // extractions and keep the lock until both streams have stopped.
    if (env.BLOOD_BROWSER_REFERENCE && !env.PLAYWRIGHT_DOWNLOAD_HOST) {
      const results = await Promise.allSettled([consume(), consume()]);
      const failure = results.find(item => item.status === 'rejected');
      if (failure) throw failure.reason;
    } else await consume();
    configure();
    for (const name of wanted) await validateHost(name, async () => {
      const library = await import('./client/index.js');
      const browser = await library[name].launch({timeout:10000});
      try { await browser.newPage(); }
      finally { await browser.close(); }
    });
  } finally { rmSync(lock, {recursive:true, force:true}); }
}
