// Run in an x64 Visual Studio developer shell with clang and lld-link on PATH.
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync} from 'node:fs';
import {join, resolve} from 'node:path';

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('Build on Windows x64');
const root = resolve(import.meta.dirname,'../..');
const dest = join(root,'artifacts/native/win32-x64');
mkdirSync(dest, {recursive:true});
for (const [dir, name] of [['runner','runner'], ['.','form-test'], ['api','api']]) {
  const cwd = join(root, dir);
  const exe = name + '.exe';
  execFileSync('blood', ['build','--release','-o',exe], {
    cwd, stdio:'inherit', timeout:480000, env:{...process.env,BLOOD_CPU:'x86-64'},
  });
  copyFileSync(join(cwd,exe), join(dest,exe));
}
