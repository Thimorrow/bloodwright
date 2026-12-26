import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindArguments, commands, parseArgv } from '../cli/commands.js';
import { errorText, terminalSafe } from '../cli/response.js';
import { parseLocator } from '../cli/targets.js';

const main = fileURLToPath(new URL('../cli/main.js', import.meta.url));

test('CLI arguments keep text and reject ambiguous values', () => {
  const {positional, options} = parseArgv(['mousewheel', '0', '-100', '-s=x', '--', '--literal']);
  assert.deepEqual(positional, ['mousewheel', '0', '-100', '--literal']);
  assert.equal(options.session, 'x');
  assert.equal(bindArguments(commands.get('type'), ['0812'], {}).text, '0812');
  assert.throws(() => parseArgv(['type', 'x', '--submit=yes']), /boolean option '--submit'/);
  assert.throws(() => bindArguments(commands.get('resize'), ['', '5'], {}), /'w' argument: expected number, received ''/);
  assert.throws(() => bindArguments(commands.get('set-media'), ['paper'], {}), /expected one of screen\|print/);
  assert.equal(parseArgv(['x', '--__proto__=y']).options.polluted, undefined);
});

test('CLI locators are parsed as data in four languages', () => {
  const calls = [];
  const page = new Proxy({}, {get:(_, name) => (...args) => { calls.push([name, ...args]); return page; }});
  for (const text of ['getByRole("button", { name: "Save" }).first()', 'page.get_by_role("button", name="Save").first',
    'getByRole(AriaRole.BUTTON, new Page.GetByRoleOptions().setName("Save")).first()',
    'GetByRole(AriaRole.Button, new() { Name = "Save" }).First']) {
    calls.length = 0;
    assert.ok(parseLocator(page, text), text);
    assert.deepEqual(calls, [['getByRole', 'button', {name:'Save'}], ['first']], text);
  }
  calls.length = 0;
  for (const text of ['getByText(process.exit())', 'evaluate("1")', 'constructor("x")', 'getByText("a"); alert(1)', 'button.getByText'])
    assert.equal(parseLocator(page, text), undefined, text);
});

test('CLI output removes terminal control sequences and driver frames', () => {
  assert.equal(terminalSafe('a\x1b]0;title\x07\x1b[31mb\x9bc', false), 'abc');
  assert.equal(terminalSafe('"\x9b"', true), '"\\u009b"');
  assert.equal(errorText(Error('check: Error: Not a checkbox\n    at run (<anonymous>:1:1)')), 'Error: Not a checkbox');
});

test('CLI session survives between processes and cleans up', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pwb-cli-'));
  const server = createServer((request, response) => {
    if (request.url === '/file') {
      response.setHeader('content-disposition', 'attachment; filename="..%2F..%2Fescape.txt"');
      return response.end('saved');
    }
    response.setHeader('content-type', 'text/html');
    response.end(`<title>Home</title><button onclick="document.title = prompt('Name?')">Ask</button><a href="/file">Get</a>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(join(dir, '.playwright'));
  const env = {...process.env, PWTEST_DAEMON_SESSION_DIR:join(dir, 'daemon'), PWTEST_CLI_GLOBAL_CONFIG:dir};
  delete env.PWTEST_SOCKETS_DIR;
  const cli = (...args) => new Promise(done => execFile(process.execPath, [main, ...args], {cwd:dir, env, timeout:30000},
    (error, stdout, stderr) => done({code:error ? error.code : 0, stdout, stderr})));
  t.after(async () => {
    await cli('close');
    server.closeAllConnections();
    server.close();
    await rm(dir, {recursive:true, force:true});
  });

  const opened = await cli('open', `127.0.0.1:${server.address().port}`);
  assert.equal(opened.code, 0, opened.stdout + opened.stderr);
  assert.match(opened.stdout, /Page Title: Home/);

  assert.match((await cli('click', 'e2')).stdout, /"prompt" dialog with message "Name\?"/);
  assert.equal((await cli('eval', '1')).code, 1);
  await cli('dialog-accept', 'Ada');
  assert.equal((await cli('--raw', 'eval', 'document.title // comment')).stdout.trim(), '"Ada"');

  // The server chooses the download name. It must stay in the output directory.
  let text = (await cli('click', 'e3')).stdout;
  for (let i = 0; i < 20 && !text.includes('Downloaded file'); i++) text += (await cli('snapshot')).stdout;
  const file = /to "([^"]+)"/.exec(text)?.[1];
  assert.match(file ?? text, /^\.playwright-cli\/[^/]+$/);
  assert.equal(await readFile(join(dir, file), 'utf8'), 'saved');

  const url = '127.0.0.1:' + server.address().port;
  const persisted = await cli('open', url, '--persistent');
  assert.equal(persisted.code, 0, persisted.stderr);
  assert.equal((await cli('localstorage-set', 'key', 'reopened')).code, 0);
  assert.equal((await cli('close')).code, 0);
  assert.equal((await cli('open', url, '--persistent')).code, 0);
  assert.match((await cli('localstorage-get', 'key')).stdout, /reopened/);
  assert.match((await cli('delete-data')).stdout, /Deleted user data/);
  assert.equal((await cli('open', url, '--profile=by-user')).code, 0);
  assert.match((await cli('list')).stdout, /user-data-dir: .*by-user/);
  assert.match((await cli('delete-data')).stdout, /No user data found/);
  assert.ok(existsSync(join(dir, 'by-user')));
  assert.match((await cli('open', '--persistent', '--browser=firefox')).stderr, /only supported in Chromium/);
  assert.match((await cli('list')).stdout, /no browsers/);
  await writeFile(join(dir, '.playwright', 'cli.config.json'), '{"browser":{"contextOptions":{"viewport":{"width":640,"height":480}}}}');
  const {pid} = JSON.parse((await cli('--json', 'open')).stdout);
  assert.match((await cli('eval', 'innerWidth')).stdout, /640/);
  assert.match((await cli('close')).stdout, /closed/);
  for (let i = 0; i < 50 && existsSync(`/proc/${pid}`); i++) await new Promise(done => setTimeout(done, 100));
  assert.throws(() => process.kill(pid, 0), {code:'ESRCH'});
});

test('CLI clicks a reference inside a data: frame', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pwb-cli-'));
  const server = createServer((_, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(`<h1>Hello</h1><iframe src="data:text/html,<button onclick='this.textContent=event.isTrusted'>World</button>` +
      `<iframe srcdoc='<button>Deep</button>'></iframe>"></iframe>` +
      `<iframe src="data:text/html,<h1>Should be invisible</h1>" style="display: none;"></iframe>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  await mkdir(join(dir, '.playwright'));
  const env = {...process.env, PWTEST_DAEMON_SESSION_DIR:join(dir, 'daemon'), PWTEST_CLI_GLOBAL_CONFIG:dir};
  delete env.PWTEST_SOCKETS_DIR;
  const cli = (...args) => new Promise(done => execFile(process.execPath, [main, ...args], {cwd:dir, env, timeout:30000},
    (error, stdout, stderr) => done({code:error ? error.code : 0, stdout, stderr})));
  t.after(async () => {
    await cli('close');
    server.closeAllConnections();
    server.close();
    await rm(dir, {recursive:true, force:true});
  });
  const snapshot = async ({stdout}) => readFile(join(dir, /\[Snapshot\]\((.+)\)/.exec(stdout)?.[1] ?? assert.fail(stdout)), 'utf8');

  const before = await snapshot(await cli('open', `127.0.0.1:${server.address().port}`));
  assert.match(before, /- button "World" \[ref=f1e2\]/);
  const deep = /- button "Deep" \[ref=(f\d+e\d+)\]/.exec(before)?.[1] ?? assert.fail(before);
  const nested = await cli('hover', deep);
  assert.equal(nested.code, 0, nested.stdout);
  assert.match(nested.stdout, /locator\('iframe'\)\.first\(\)\.contentFrame\(\)\.locator\('iframe'\)\.contentFrame\(\)\.getByRole\('button', \{ name: 'Deep' \}\)\.hover/);
  const clicked = await cli('click', 'f1e2');
  assert.equal(clicked.code, 0, clicked.stdout);
  assert.ok(clicked.stdout.includes("await page.locator('iframe').first().contentFrame().getByRole('button', { name: 'World' }).click();"), clicked.stdout);
  assert.match(await snapshot(clicked), /- button "true"/);
  assert.match((await cli('click', 'f1e99')).stdout, /Ref f1e99 not found/);
});
