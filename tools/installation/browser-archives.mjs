// Download layout for the pinned Playwright fixture, independent of npm.
import { createReadStream, readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { release } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const cdns = Object.freeze([
  'https://cdn.playwright.dev/dbazure/download/playwright',
  'https://playwright.download.prss.microsoft.com/dbazure/download/playwright',
  'https://cdn.playwright.dev',
]);

export function allowedEndpoint(url) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    ['cdn.playwright.dev', 'playwright.download.prss.microsoft.com', 'storage.googleapis.com',
      // The pinned failover fixture deliberately makes other mirrors unresolvable.
      'cdn.playwright.dev.does-not-resolve.playwright.dev',
      'playwright.download.prss.microsoft.com.does-not-resolve.playwright.dev',
      'playwright.azureedge.net', 'playwright2.blob.core.windows.net'].includes(url.hostname);
}

function linuxDistribution() {
  const os = readFileSync('/etc/os-release', 'utf8');
  const field = key => os.match(new RegExp('^' + key + '="?([a-z0-9.]+)"?$', 'm'))?.[1];
  const distro = field('ID') + '-' + field('VERSION_ID');
  if (!/^(ubuntu-(22|24|26)\.04|debian-1[23])$/.test(distro))
    throw Error('Unsupported Linux browser archive: ' + distro);
  return distro;
}

export function archivePath(name, revision, {platform = process.platform, arch = process.arch,
  kernel = Number.parseInt(release()), distro} = {}) {
  if (!['darwin', 'linux'].includes(platform) || !['x64', 'arm64'].includes(arch))
    throw Error('Unsupported browser archive platform');
  const mac = platform === 'darwin';
  const suffix = arch === 'arm64' ? '-arm64' : '';
  if (name === 'chromium' || name === 'chromium-headless-shell') {
    const target = mac ? 'mac-' + arch : suffix ? 'linux-arm64' : 'linux64';
    const binary = name === 'chromium' ? 'chrome' : 'chrome-headless-shell';
    if (revision !== 1260) throw Error('Unknown Chrome for Testing revision');
    return 'builds/cft/161.0.8219.4/' + target + '/' + binary + '-' + target + '.zip';
  }
  if (!['firefox', 'webkit', 'ffmpeg'].includes(name)) throw Error('Unknown browser archive');
  let target = mac ? 'mac' : 'linux';
  if (name !== 'ffmpeg' && !mac) target = distro ?? linuxDistribution();
  if (name === 'webkit' && mac) {
    if (kernel < 24) throw Error('This WebKit fixture needs macOS 15 or newer');
    target += kernel === 24 ? '-15' : '-26';
  }
  return 'builds/' + name + '/' + revision + '/' + name + '-' + target + suffix + '.zip';
}

export function archiveURLs(name, revision, env, host) {
  const path = archivePath(name, revision, host);
  const selected = env.PW_TEST_CDN_THAT_SHOULD_WORK;
  if (selected && !cdns.includes(selected)) throw Error('Unknown Playwright CDN');
  if (env.PLAYWRIGHT_DOWNLOAD_HOST) {
    const mirror = new URL(env.PLAYWRIGHT_DOWNLOAD_HOST);
    if (!['http:', 'https:'].includes(mirror.protocol) || mirror.username || mirror.password ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(mirror.hostname) || mirror.search || mirror.hash)
      throw Error('Expected a local browser mirror');
    return [mirror.href.replace(/\/$/, '') + '/' + path];
  }
  // Chrome for Testing has a separate distribution and a single origin.
  if (path.startsWith('builds/cft/')) return [cdns[2] + '/' + path];
  return cdns.map(origin => {
    const url = new URL(origin + '/' + path);
    if (selected && origin !== selected) url.hostname += '.does-not-resolve.playwright.dev';
    return url.href;
  });
}

// Never extract a downloaded path directly. Walk the trusted build instead,
// copy permissions from it and require byte equality for every installed file.
export async function installVerifiedZip(zip, reference, stage) {
  if (!(await lstat(join(reference, 'INSTALLATION_COMPLETE'))).isFile())
    throw Error('Incomplete reference browser');
  const entries = new Map();
  for (const name of zip.names()) {
    if (name.endsWith('/')) continue;
    const key = name.replace(/^\.\//, '').normalize('NFC');
    if (entries.has(key)) throw Error('Ambiguous browser archive entry: ' + key);
    entries.set(key, name);
  }
  const links = [];
  let files = 0;
  async function visit(folder) {
    for (const entry of await readdir(join(reference, folder), {withFileTypes:true})) {
      if (!folder && ['INSTALLATION_COMPLETE', 'DEPENDENCIES_VALIDATED'].includes(entry.name)) continue;
      const path = join(folder, entry.name);
      const source = join(reference, path), destination = join(stage, path);
      if (entry.isDirectory()) {
        await mkdir(destination);
        await visit(path);
        continue;
      }
      const key = path.normalize('NFC');
      const name = entries.get(key);
      if (!name) throw Error('Missing browser archive entry: ' + path);
      entries.delete(key);
      if (entry.isSymbolicLink()) {
        const link = await readlink(source);
        const target = relative(stage, resolve(dirname(destination), link));
        if (isAbsolute(link) || target === '..' || target.startsWith('..' + sep) ||
            !(await zip.read(name, Buffer.byteLength(link))).equals(Buffer.from(link)))
          throw Error('Unexpected browser link: ' + path);
        links.push([link, destination]);
        continue;
      }
      if (!entry.isFile()) throw Error('Unsupported browser file: ' + path);
      const {size, mode} = await lstat(source);
      const body = await zip.read(name, size);
      let offset = 0;
      for await (const chunk of createReadStream(source)) {
        if (!chunk.equals(body.subarray(offset, offset + chunk.length)))
          throw Error('Browser archive differs from the reference: ' + path);
        offset += chunk.length;
      }
      if (offset !== size || body.length !== size) throw Error('Browser archive size mismatch: ' + path);
      await writeFile(destination, body, {flag:'wx', mode:mode & 0o777});
      ++files;
    }
  }
  await visit('');
  if (!files || entries.size) throw Error('Unexpected browser archive contents');
  for (const [link, path] of links) await symlink(link, path);
  await writeFile(join(stage, 'INSTALLATION_COMPLETE'), '', {flag:'wx'});
}
