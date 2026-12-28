// Download the tested Blood Browser release. The digests live here because
// upstream publishes its checksum file next to the archives, unsigned.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BLOOD_BROWSER_VERSION as version } from './browser-types.js';

const builds = {
  'darwin-arm64': ['macos-arm64', 'e8fdd3185fa9eb95e19add2e6353cba49a078b5eebcf002f58f352f638d185bd'],
  'linux-arm64': ['linux-arm64', '8280d911ca4b123d770bdae730066028b949377da358ce9e8a40d217397af449'],
  'linux-x64': ['linux-x64', '8671c280575f8b568869f02c2dc51c84338bcbe4a8cd6ff359641ea9d3a6fd2c'],
};

export async function installBloodBrowser(root, { platform = process.platform + '-' + process.arch, get = fetch } = {}) {
  if (!builds[platform]) throw Error('Blood Browser is unavailable for ' + platform + '. It supports Apple silicon Macs and Linux on arm64 or x64.');
  const [name, digest] = builds[platform];
  const dest = join(root, 'blood-browser-' + version);
  const executable = join(dest, 'blood-browser');
  if (existsSync(executable)) return executable;
  const url = `https://github.com/context-dot-dev/blood-browser/releases/download/v${version}/blood-browser-${name}.gz`;
  const response = await get(url, { signal:AbortSignal.timeout(300000) });
  if (!response.ok) throw Error('Cannot download ' + url + ': HTTP ' + response.status);
  const archive = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== digest) throw Error(`Checksum mismatch for ${url}\nExpected ${digest}\nReceived ${actual}\nNothing was installed.`);
  mkdirSync(root, { recursive:true });
  const stage = mkdtempSync(join(root, '.blood-browser-'));
  try {
    const file = join(stage, 'blood-browser');
    writeFileSync(file, gunzipSync(archive));
    chmodSync(stage, 0o755);
    chmodSync(file, 0o755);
    try { execFileSync(file, ['version'], { stdio:['ignore', 'ignore', 'pipe'], timeout:30000 }); }
    catch (error) {
      throw Error('Blood Browser does not start on this machine. It needs macOS 15, or Linux with glibc 2.28 and AVX2 (x64) or Armv8.2 (arm64).\n' +
        String(error.stderr || error.message).trim());
    }
    try { renameSync(stage, dest); }
    // Another install finished first.
    catch (error) { if (!existsSync(executable)) throw error; }
  } finally { rmSync(stage, { recursive:true, force:true }); }
  return executable;
}

if (import.meta.main) {
  try {
    console.log('Blood Browser ' + version + ': ' + await installBloodBrowser(resolve(process.env.PW_BROWSER_DIR)));
    console.warn('Blood Browser is experimental and has no browser sandbox. Use it only for pages you trust, and Chromium for everything else.');
  }
  catch (error) {
    console.error(error.message + (error.cause ? '\n' + error.cause.message : ''));
    process.exitCode = 1;
  }
}
