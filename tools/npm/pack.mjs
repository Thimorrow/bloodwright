// Build only tracked runtime files in isolation. Never pack the checkout itself.
import { packageCurl } from './curl-windows.mjs';
import { buildLinux } from './linux.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
if (!windows && (process.platform !== 'darwin' || process.arch !== 'arm64')) throw Error('Build on Apple Silicon with Docker');
const version = '0.2.0';
const stage = mkdtempSync(join(tmpdir(), 'bloodwright-'));
const output = join(root, 'artifacts');
const run = (cmd, args, cwd = stage) => execFileSync(cmd, args, {cwd, stdio:'inherit'});
try {
  const files = execFileSync('git', ['ls-files', '-z'], {cwd:root, encoding:'utf8'}).split('\0');
  for (const file of files) {
    if (file !== 'api/package.lock' && !/^(?:(?:runner\/|api\/)?[^/]+\.blood|client\/(?!test\/).+\.(?:js|mjs|cjs)|client\/cli\/(?:SKILL\.md|dashboard\.html|annotation\.html)|client\/package\.json|LICENSE|NOTICE|tools\/engines.sh)$/.test(file)) continue;
    mkdirSync(dirname(join(stage, file)), {recursive:true});
    copyFileSync(join(root, file), join(stage, file));
  }
  const win = join(output,'native/win32-x64');
  const winDest = join(stage,'native/win32-x64');
  mkdirSync(winDest,{recursive:true});
  for (const helper of ['windows-host.mjs','windows-pipe.mjs']) {
    if (!existsSync(join(stage,'client',helper))) throw Error('Missing tracked Windows helper: ' + helper);
  }
  for (const name of ['runner','api','form-test']) {
    const file = name + '.exe';
    copyFileSync(join(win,file),join(winDest,file));
  }
  packageCurl(stage, output);
  if (windows) {
    const licenses = join(stage,'licenses/blood');
    mkdirSync(licenses,{recursive:true});
    for (const file of ['LICENSE','THIRD-PARTY-NOTICES.md','UNICODE-LICENSE.txt'])
      copyFileSync(join(process.env.BLOOD_HOME,file),join(licenses,file));
  } else {
    // The checkout runs node client/spec-host.mjs from its root. Installed
    // runners keep the caller's cwd and locate the host through the private PATH.
    let hosts = 0;
    for (const file of files.filter(f => /^runner\/.*\.blood$/.test(f) && !f.endsWith('_tests.blood'))) {
      const path = join(stage,file);
      const source = readFileSync(path,'utf8');
      writeFileSync(path,source.replaceAll('"node", "client/spec-host.mjs"', () => {
        hosts++;
        return '"bloodwright-spec-host"';
      }));
    }
    if (hosts !== 8) throw Error('Review runner host entry points before packaging');
    mkdirSync(join(stage,'libexec'));
    writeFileSync(join(stage,'libexec/bloodwright-spec-host'), "#!/usr/bin/env node\nimport('../client/spec-host.mjs');\n", {mode:0o755});
    for (const arch of ['arm64','x64']) {
      const dest = join(stage,'native','darwin-' + arch);
      mkdirSync(dest,{recursive:true});
      const flags = arch === 'x64' ? ['--lto','full','--target','x86_64-apple-darwin'] : [];
      for (const [dir,binary] of [['.','form-test'],['runner','runner'],['api','api']]) {
        run('blood',['build','--release',...flags,'-o',join(dest,binary)],join(stage,dir));
      }
      run(join(dest,'runner'),['--help']);
    }
    buildLinux(stage,join(output,'npm-build'));
  }
  const {devDependencies: deps} = JSON.parse(readFileSync(join(root,'bench/package.json')));
  const manifest = {
    name:'bloodwright', version, ...(windows ? {private:true} : {}), description:'Experimental Blood browser driver and TypeScript test runner', license:'Apache-2.0',
    repository:{type:'git', url:'git+https://github.com/Thimorrow/bloodwright.git'},
    os:windows ? ['win32'] : ['darwin','linux','win32'], cpu:windows ? ['x64'] : ['arm64','x64'], engines:{node:'^24.11.0 || >=25.9.0'},
    bin:{bloodwright:'bin.mjs'},
    files:['NOTICE','package.blood','libexec','bin.mjs','windows.mjs','tools/engines.sh','native','licenses','client'],
    dependencies:{'playwright-core':deps['playwright-core'], typescript:deps.typescript, json5:deps.json5},
  };
  const meta = join(stage,'package.blood');
  writeFileSync(meta,readFileSync(meta,'utf8').replace(/version: "[^"]+"/, 'version: "' + version + '"'));
  writeFileSync(join(stage,'package.json'), JSON.stringify(manifest,null,2));
  for (const file of ['bin.mjs','windows.mjs','README.md']) copyFileSync(join(import.meta.dirname,file),join(stage,file));
  mkdirSync(output,{recursive:true});
  const npm = windows ? join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js') : null;
  run(windows ? process.execPath : 'npm',[...(windows ? [npm] : []),'pack','--ignore-scripts','--silent','--pack-destination',output]);
} finally {
  rmSync(stage,{recursive:true,force:true});
}
