// Keep the original electronTest.ts fixtures, including their teardown and
// packaged-app copies. Resolve Electron relative to the pinned checkout.
import { accessSync, constants, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { chromium } from '../client/index.js';
import { launchElectron } from '../client/electron.js';

const root = new URL('../.reference/playwright/node_modules/electron/', import.meta.url);
const version = '42.11.16';
const binary = process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' :
  process.platform === 'win32' ? 'electron.exe' : 'electron';
const executablePath = fileURLToPath(new URL('dist/' + binary, root));
// Electron's npm entry point can run its installer when files are absent.
// The upstream fixture also requires that entry point for packaged apps.
const read = file => readFileSync(new URL(file, root), 'utf8');
if (process.env.ELECTRON_OVERRIDE_DIST_PATH || read('path.txt') !== binary ||
    JSON.parse(read('package.json')).version !== version || read('dist/version').trim() !== version)
  throw Error('Expected the pinned local Electron ' + version + ' distribution');
accessSync(executablePath, constants.X_OK);
export const _electron = {
  launch: options => launchElectron(chromium, {...options, executablePath:options.executablePath ?? executablePath}),
};
export const utils = {
  removeFolders: paths => Promise.all(paths.map(path => rm(path, {recursive:true, force:true, maxRetries:5}))),
};
export { traceViewerFixtures } from './reference-electron-trace.mjs';
