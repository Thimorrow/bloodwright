// Use the same TLS reporting backend for Windows packages on both build hosts.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync} from 'node:fs';
import {dirname, join} from 'node:path';

export function packageCurl(stage, output) {
  const name = 'curl-8.24.0_4-win64-mingw';
  const archive = join(output, 'npm-build', name + '.zip');
  mkdirSync(dirname(archive), {recursive:true});
  if (!existsSync(archive)) {
    execFileSync('curl', ['-q','--proto','=https','--proto-redir','=https','-fsSL','--retry','2','--max-time','180',
      '-o', archive, 'https://curl.se/windows/dl-8.24.0_4/' + name + '.zip']);
  }
  const hash = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (hash !== '0dde57adcdb805c3eb0a1200d944527c19c16bddc84c5465ce3efdad7b4e4064')
    throw Error('Windows curl checksum mismatch');
  const tar = process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/tar.exe') : 'tar';
  execFileSync(tar, ['-xf', archive, '-C', stage]);
  const source = join(stage, name);
  copyFileSync(join(source, 'bin/curl.exe'), join(stage, 'native/win32-x64/curl.exe'));
  const dest = join(stage, 'licenses/curl');
  mkdirSync(dest, {recursive:true});
  for (const file of ['COPYING.txt','BUILD-MANIFEST.txt','BUILD-HASHES.txt'])
    copyFileSync(join(source, file), join(dest, file));
  for (const dep of readdirSync(join(source, 'dep'))) {
    const dir = join(source, 'dep', dep);
    const notices = readdirSync(dir).filter(file => /^(AUTHORS|COPYING|LICENSE)\./i.test(file));
    if (!notices.length) throw Error('Missing curl dependency notice for ' + dep);
    mkdirSync(join(dest, dep));
    for (const file of notices) copyFileSync(join(dir, file), join(dest, dep, file));
  }
}
