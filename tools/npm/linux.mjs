import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const targets = [
  ['arm64','arm64','arm64','5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870'],
  ['x64','amd64','x86_64','48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6'],
];

export function buildLinux(stage, cache) {
  mkdirSync(cache,{recursive:true});
  // Populate only the locked API dependencies before the offline Docker builds.
  const packages = join(stage, 'blood-packages');
  execFileSync('blood', ['pkg', 'fetch'], {
    cwd: join(stage, 'api'), env: {...process.env, BLOOD_PKG_CACHE: packages}, stdio: 'inherit',
  });
  for (const [arch, dockerArch, cpu, hash] of targets) {
    const name = 'blood-0.0.26-linux-' + cpu + '.tar.gz';
    const archive = join(cache,name);
    if (!existsSync(archive)) execFileSync('curl',['-q','-fsSL','--retry','2','--max-time','240','-o',archive,
      'https://github.com/anomalyco/blood/releases/download/v0.0.26/' + name]);
    if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== hash)
      throw Error('Blood checksum mismatch for ' + name);
    if (arch === 'arm64') {
      mkdirSync(join(stage,'licenses/blood'),{recursive:true});
      execFileSync('tar',['xzf',archive,'-C',join(stage,'licenses/blood'),'LICENSE','THIRD-PARTY-NOTICES.md','UNICODE-LICENSE.txt']);
    }
    const dest = join(stage,'native','linux-' + arch);
    mkdirSync(dest,{recursive:true});
    execFileSync('docker',['run','--rm','--platform','linux/' + dockerArch,'--network','none',
      '-v',stage + ':/src:ro','-v',dest + ':/out','-v',archive + ':/compiler.tar.gz:ro',
      'bloodwright-build:' + dockerArch,'sh','-ec',`
        mkdir /compiler /build /build/runner /build/api
        tar xzf /compiler.tar.gz -C /compiler
        export PATH=/compiler:$PATH
        cd /build
        cp /src/*.blood .
        cp /src/runner/*.blood runner/
        cp /src/api/*.blood /src/api/package.lock api/
        blood --version
        blood build --release -o form-test
        (cd runner && blood build --release)
        (cd api && BLOOD_PKG_CACHE=/src/blood-packages blood build --release --frozen)
        ./runner/runner --help >/dev/null
        cp form-test runner/runner api/api /out/
      `],{stdio:'inherit',timeout:600000});
  }
}
