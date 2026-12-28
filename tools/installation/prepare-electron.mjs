// Populate a dedicated cache for the pinned, disposable Electron fixtures.
// Run once while online. No Electron process or Electron app is launched here.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reference } from './packages.mjs';

const cwd = join(reference, '../electron-install');
mkdirSync(cwd, {recursive:true, mode:0o700});
const version = '42.3.3';
writeFileSync(join(cwd, 'package.json'), JSON.stringify({
  private:true, overrides:{yauzl:'^3.3.2'}, dependencies:{electron:version},
}));
const options = {cwd, stdio:'inherit', timeout:300000};
execFileSync('npm', ['install', '--cache', join(cwd, 'npm'), '--ignore-scripts', '--no-audit', '--no-fund'], options);
const env = {...process.env, electron_config_cache:join(cwd, 'binary')};
delete env.ELECTRON_OVERRIDE_DIST_PATH;
delete env.ELECTRON_SKIP_BINARY_DOWNLOAD;
execFileSync(process.execPath, ['node_modules/electron/install.js', '--no'], {...options, env});
