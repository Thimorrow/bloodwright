import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ZipArchive, ZipWriter } from '../../client/har-zip.js';
import { allowedEndpoint, archivePath, archiveURLs, cdns, installVerifiedZip } from './browser-archives.mjs';

const mac = {platform:'darwin', arch:'arm64', kernel:25};
const linux = {platform:'linux', arch:'x64', distro:'debian-12'};

test('pinned builds select platform ZIP paths for the CDN and forwarding mirror', () => {
  assert.equal(archivePath('webkit', 2413, mac), 'builds/webkit/2413/webkit-mac-26-arm64.zip');
  assert.equal(archivePath('firefox', 1589, linux), 'builds/firefox/1589/firefox-debian-12.zip');
  assert.equal(archivePath('ffmpeg', 1013, mac), 'builds/ffmpeg/1013/ffmpeg-mac-arm64.zip');
  assert.deepEqual(archiveURLs('chromium-headless-shell', 1260, {PLAYWRIGHT_DOWNLOAD_HOST:'http://localhost:8123'}, mac),
    ['http://localhost:8123/builds/cft/161.0.8219.4/mac-arm64/chrome-headless-shell-mac-arm64.zip']);
  for (const origin of cdns) {
    const urls = archiveURLs('ffmpeg', 1013, {PW_TEST_CDN_THAT_SHOULD_WORK:origin}, linux);
    assert.deepEqual(urls.filter(url => !url.includes('.does-not-resolve.')), [origin + '/builds/ffmpeg/1013/ffmpeg-linux.zip']);
    assert.ok(urls.every(url => allowedEndpoint(new URL(url))));
  }
  assert.throws(() => archiveURLs('ffmpeg', 1013, {PW_TEST_CDN_THAT_SHOULD_WORK:'https://example.org'}, mac));
  assert.throws(() => archiveURLs('ffmpeg', 1013, {PLAYWRIGHT_DOWNLOAD_HOST:'https://example.org'}, mac));
  for (const url of ['http://cdn.playwright.dev', 'https://cdn.playwright.dev:9000', 'https://example.org'])
    assert.equal(allowedEndpoint(new URL(url)), false);
});

test('ZIP installation requires all reference bytes, including link targets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'blood-browser-zip-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const reference = join(root, 'reference');
  await mkdir(join(reference, 'bin'), {recursive:true});
  await writeFile(join(reference, 'bin/app'), 'good');
  await symlink('bin/app', join(reference, 'current'));
  await writeFile(join(reference, 'INSTALLATION_COMPLETE'), '');
  async function install(files) {
    const writer = new ZipWriter();
    for (const [name, body] of Object.entries(files)) await writer.add(name, Buffer.from(body));
    const stage = await mkdtemp(join(root, 'stage-'));
    await installVerifiedZip(new ZipArchive(Buffer.concat([...writer.output()])), reference, stage);
    return stage;
  }
  const files = {'bin/app':'good', current:'bin/app'};
  const stage = await install(files);
  assert.equal(await readFile(join(stage, 'bin/app'), 'utf8'), 'good');
  assert.equal(await readlink(join(stage, 'current')), 'bin/app');
  assert.equal(await readFile(join(stage, 'INSTALLATION_COMPLETE'), 'utf8'), '');
  await assert.rejects(install({...files, 'bin/app':'evil'}), /differs/);
  await assert.rejects(install({...files, current:'bad/app'}), /link/);
  await assert.rejects(install({'bin/app':'good'}), /Missing/);
  await assert.rejects(install({...files, extra:'extra'}), /Unexpected/);
});
