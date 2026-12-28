import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { _baseTest, expect as baseExpect } from '../client/test.js';
import { workspace } from './installation/workspace.mjs';

export const expect = baseExpect.extend({
  toHaveLoggedSoftwareDownload(output, expected) {
    if (typeof output !== 'string') throw Error('Expected argument to be a string.');
    const pattern = /\(playwright (chromium|chromium-headless-shell|firefox|webkit|winldd|ffmpeg) v(?:tot-)?\d+\) downloaded/gim;
    const actual = new Set([...output.matchAll(pattern)].map(match => match[1].toLowerCase()));
    const wanted = new Set(expected);
    return {pass:actual.size === wanted.size && [...wanted].every(name => actual.has(name)),
      message:() => 'Expected downloads ' + [...wanted] + ', received ' + [...actual]};
  },
});

export const test = _baseTest.extend({
  isolateBrowsers:[false, {option:true}],
  allowGlobalInstall:[false, {option:true}],
  installation:[async ({isolateBrowsers, allowGlobalInstall}, use, info) => {
    const active = await workspace(info.outputDir, isolateBrowsers, allowGlobalInstall);
    const original = globalThis.__dirname;
    // The two bundle specs read .registry.json relative to their own directory.
    if (/\/bundle-(size|licenses)\.spec\.ts$/.test(globalThis.__filename)) globalThis.__dirname = active.registry;
    try { await use(active); }
    finally { globalThis.__dirname = original; await active.close(); }
  }, {auto:true}],
  registry:async ({installation}, use) => use(installation),
  tmpWorkspace:async ({installation}, use) => use(installation.cwd),
  _browsersPath:async ({installation}, use) => use(installation.browsers),
  exec:async ({installation}, use) => use(installation.exec),
  writeFiles:async ({tmpWorkspace}, use) => use(async files => {
    for (const [name, content] of Object.entries(files)) {
      const path = resolve(tmpWorkspace, name);
      if (!path.startsWith(tmpWorkspace + sep)) throw Error('Invalid workspace path');
      mkdirSync(dirname(path), {recursive:true});
      writeFileSync(path, content);
    }
  }),
  tsc:async ({exec}, use) => {
    await exec('npm i typescript@5.2.2 @types/node@18');
    await use(args => exec('npx tsc', args));
  },
  checkInstalledSoftwareOnDisk:async ({isolateBrowsers, _browsersPath}, use) => use(async expected => {
    if (!isolateBrowsers) throw Error('Browser installation checks require isolateBrowsers');
    let files = [];
    try { files = readdirSync(_browsersPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    expect(new Set(files.filter(file => !file.startsWith('.')).map(file => file.split('-')[0].replaceAll('_','-')))).toEqual(new Set(expected));
  }),
});
