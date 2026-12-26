// Build only tracked runtime files in isolation. Never pack the checkout itself.
import { buildLinux } from './linux.mjs';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('Build on Apple Silicon with Docker');
const version = '0.1.1';
const stage = mkdtempSync(join(tmpdir(), 'bloodwright-'));
const output = join(root, 'artifacts');
const run = (cmd, args, cwd = stage) => execFileSync(cmd, args, {cwd, stdio:'inherit'});
try {
  const files = execFileSync('git', ['ls-files', '-z'], {cwd:root, encoding:'utf8'}).split('\0');
  for (const file of files) {
    if (!/^(?:(?:runner\/|api\/)?[^/]+\.blood|client\/(?!test\/).+\.(?:js|mjs)|client\/cli\/SKILL\.md|client\/package\.json|LICENSE|NOTICE|tools\/engines.sh)$/.test(file)) continue;
    mkdirSync(dirname(join(stage, file)), {recursive:true});
    copyFileSync(join(root, file), join(stage, file));
  }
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
  if (hosts !== 4) throw Error('Review runner host entry points before packaging');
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
  const {devDependencies: deps} = JSON.parse(readFileSync(join(root,'bench/package.json')));
  const manifest = {
    name:'bloodwright', version, description:'Experimental Blood browser driver and TypeScript test runner', license:'Apache-2.0',
    os:['darwin','linux'], cpu:['arm64','x64'], engines:{node:'>=25.9.0'},
    bin:{bloodwright:'bin.mjs'},
    files:['NOTICE','package.blood','libexec','bin.mjs','tools/engines.sh','native','licenses','client'],
    dependencies:{'playwright-core':deps['playwright-core'], typescript:deps.typescript, json5:deps.json5},
  };
  writeFileSync(join(stage,'package.json'), JSON.stringify(manifest,null,2));
  for (const file of ['bin.mjs','README.md']) copyFileSync(join(import.meta.dirname,file),join(stage,file));
  mkdirSync(output,{recursive:true});
  run('npm',['pack','--ignore-scripts','--silent','--pack-destination',output]);
} finally {
  rmSync(stage,{recursive:true,force:true});
}
