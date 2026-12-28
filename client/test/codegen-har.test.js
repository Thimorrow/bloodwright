import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findLanguage, generateSource } from '../recorder/codegen.js';

test('codegen quotes the archive path and installs replay before navigation', () => {
  const options = {browserName:'chromium', launchOptions:{}, contextOptions:{},
    recordHar:{path:"one's.har", urlFilter:'**/*.js'}};
  const action = {alias:'page', action:{name:'navigate', url:'http://localhost/'}, signals:{}};
  const source = id => generateSource(findLanguage(id), [action], options).text;
  assert.ok(source('playwright-test').includes("page.routeFromHAR('one\\'s.har', {\n    url: '**/*.js'\n  });\n  await page.goto("));
  assert.match(source('python-async'), /await context\.route_from_har\("one's.har", url="\*\*\/\*.js"\)/);
  assert.match(source('java-junit'), /import java.nio.file.\*;/);
  assert.doesNotMatch(source('javascript'), /recordHar/);
});

test('codegen saves only matching requests on exit', {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codegen-har-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, {'Content-Type':'text/javascript'}).end('window.loaded=true;');
    res.writeHead(200, {'Content-Type':'text/html'}).end('<script src="/app.js"></script>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const file = join(dir, 'recording.har');
  const cli = spawn(process.execPath, ['client/codegen-cli.mjs', '--save-har', file, '--save-har-glob', '**/*.js', url]);
  t.after(() => { if (cli.exitCode === null) cli.kill(); });
  let stderr = '';
  cli.stderr.on('data', chunk => stderr += chunk);
  cli.stdout.resume();
  cli.stdin.end('exit\n');
  const [code] = await once(cli, 'close');
  assert.equal(code, 0, stderr);
  const {log} = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(log.entries.map(e => e.request.url), [url + 'app.js']);
  assert.equal(log.entries[0].response.status, 200);
});
