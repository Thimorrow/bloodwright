// Exercise npm's real .cmd links from a project outside the repository.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {copyFileSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

if (process.platform !== 'win32') throw Error('Run on Windows');
const root = resolve(import.meta.dirname,'../..');
const cwd = mkdtempSync(join(tmpdir(),'bloodwright test '));
const env = {...process.env};
for (const key of Object.keys(env))
  if (/^(BLOOD_|CHROMIUM$|FIREFOX$|WEBKIT$|PLAYWRIGHT_BROWSERS_PATH$)/i.test(key)) delete env[key];
function run(command, status = 0, input) {
  const result = spawnSync(process.env.ComSpec, ['/d','/c',command], {
    cwd, env, input, timeout:180000, encoding:'utf8', windowsHide:true,
  });
  if (result.error) throw result.error;
  const text = result.stdout + result.stderr;
  console.log(text.trim());
  assert.equal(result.status, status, command);
  return text;
}
try {
  writeFileSync(join(cwd,'package.json'), '{"private":true,"type":"module"}');
  for (const file of ['guest.spec.ts','fixture.html'])
    copyFileSync(join(root,'examples',file), join(cwd,file));
  copyFileSync(join(root,'artifacts/bloodwright-0.1.4.tgz'), join(cwd,'local.tgz'));
  run('npm.cmd install --ignore-scripts --no-fund --no-audit -D local.tgz');
  const cli = 'node_modules\\.bin\\bloodwright.cmd ';
  assert.match(run('node_modules\\bloodwright\\native\\win32-x64\\curl.exe -V'), /curl 8\.24\.0 .*LibreSSL/);
  run(cli + 'install');
  assert.match(run(cli + 'cli --version'), /0\.1\.4/);
  env.PWTEST_DAEMON_SESSION_DIR = join(cwd,'sessions');
  run(cli + 'cli open about:blank');
  try {
    assert.match(run(cli + 'cli list'), /default/);
  } finally {
    run(cli + 'cli close');
  }
  assert.match(run(cli + 'test --list guest.spec.ts'), /Total: 2 tests/);
  assert.match(run(cli + 'test --browser all --workers 2 --reuse-browser guest.spec.ts'), /6 passed, 0 failed/);
  writeFileSync(join(cwd,'failure.spec.ts'), "import {test,expect} from '@playwright/test'; test('fails',()=>expect(1).toBe(2));");
  assert.match(run(cli + 'test failure.spec.ts', 1), /1 failed/);
  writeFileSync(join(cwd,'server.cjs'), `
    const server = require('node:http').createServer((req, res) => res.end('ready'));
    server.listen(0, '127.0.0.1', () => {
      require('node:fs').writeFileSync('port.txt', String(server.address().port));
      console.log('listening');
    });
  `);
  writeFileSync(join(cwd,'playwright.config.ts'), `
    import {defineConfig} from '@playwright/test';
    export default defineConfig({testDir:'.', webServer:{
      command:'node server.cjs', wait:{stdout:/listening/}, timeout:10000,
      gracefulShutdown:{signal:'SIGTERM', timeout:500},
    }});
  `);
  assert.match(run(cli + 'test guest.spec.ts'), /2 passed, 0 failed/);
  const probe = createServer();
  probe.listen(Number(readFileSync(join(cwd,'port.txt'), 'utf8')), '127.0.0.1');
  await once(probe, 'listening');
  probe.close();
  await once(probe, 'close');
  assert.match(run(cli + 'mcp chromium', 0, '{"id":1,"jsonrpc":"2.0","method":"initialize","params":{}}\n'), /serverInfo/);
} finally {
  await rm(cwd,{recursive:true,force:true,maxRetries:8,retryDelay:150});
}
