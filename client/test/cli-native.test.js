import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { bindArguments, commands, parseArgv } from '../cli/commands.js';
import { errorText, Response, terminalSafe } from '../cli/response.js';
import { parseLocator } from '../cli/targets.js';
import { channelListing, extensionError, findServer, listServers, renderServers } from '../cli/registry.js';
import { chromium } from '../index.js';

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

test('CLI exports stay private under a permissive umask, including overwrites and symlinks', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pwb-cli-export-'));
  const umask = process.umask(0);
  const mode = async file => (await stat(file)).mode & 0o777;
  try {
    const outputDir = join(cwd, 'exports', 'nested');
    const response = new Response({outputDir}, {cwd});
    const options = {title:'Storage state', prefix:'storage-state', ext:'json'};
    const state = JSON.stringify({cookies:[], origins:[]});
    const saved = await response.save(state, options);
    assert.match(saved.name, /^exports\/nested\/storage-state-.*\.json$/);
    assert.equal(await readFile(join(cwd, saved.name), 'utf8'), state);
    assert.equal(await mode(join(cwd, saved.name)), 0o600);
    assert.equal(await mode(outputDir), 0o700);
    assert.equal(await mode(join(cwd, 'exports')), 0o700);

    const shared = join(cwd, 'shared');
    const file = join(shared, 'state.json');
    await mkdir(shared, {mode:0o755});
    await writeFile(file, '{}');
    await chmod(file, 0o644);
    assert.deepEqual(await response.save(state, {...options, filename:'shared/state.json'}), {
      name:'shared/state.json', link:'- [Storage state](shared/state.json)',
    });
    assert.equal(await readFile(file, 'utf8'), state);
    assert.equal(await mode(file), 0o600);
    assert.equal(await mode(shared), 0o755);

    const target = join(shared, 'untouched.json');
    const link = join(shared, 'link.json');
    await writeFile(target, 'keep');
    await symlink(target, link);
    await response.save(state, {...options, filename:'shared/link.json'});
    assert.equal((await lstat(link)).isSymbolicLink(), false);
    assert.equal(await readFile(link, 'utf8'), state);
    assert.equal(await readFile(target, 'utf8'), 'keep');
    assert.equal(await mode(link), 0o600);
    assert.deepEqual((await readdir(shared)).sort(), ['link.json', 'state.json', 'untouched.json']);
  } finally {
    process.umask(umask);
    await rm(cwd, {recursive:true, force:true});
  }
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
  assert.match(file?.split(sep).join('/') ?? text, /^\.playwright-cli\/[^/]+$/);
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

async function workspaceCli(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pwb-cli-'));
  await mkdir(join(dir, '.playwright'));
  const env = {...process.env, PWTEST_DAEMON_SESSION_DIR:join(dir, 'daemon'), PWTEST_CLI_GLOBAL_CONFIG:dir, ...extra};
  delete env.PWTEST_SOCKETS_DIR;
  delete env.PLAYWRIGHT_CLI_SESSION;
  const cli = (...args) => new Promise(done => execFile(process.execPath, [main, ...args], {cwd:dir, env, timeout:30000},
    (error, stdout, stderr) => done({code:error ? error.code : 0, stdout, stderr})));
  t.after(async () => {
    await cli('kill-all');
    await rm(dir, {recursive:true, force:true});
  });
  return {cli, dir, env};
}
const alive = pid => { try { return process.kill(pid, 0); } catch { return false; } };
async function until(check) {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise(done => setTimeout(done, 100));
  }
  assert.fail('Timed out: ' + check);
}

test('attach validates its flags and names the session after a channel', async t => {
  const {cli, dir} = await workspaceCli(t, {PWTEST_CLI_CHANNEL_SCAN_DISABLED_FOR_TEST:'1'});
  const errorLogs = async () => (await readdir(join(dir, 'daemon'), {recursive:true})).map(file => basename(file));
  for (const args of [['--cdp=chrome-dev', '--endpoint=/tmp/foo'], ['name', '--extension'], ['--cdp=chrome', '--extension']]) {
    const result = await cli('attach', ...args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /only one of \[name\], --cdp, --endpoint, or --extension can be specified/);
  }
  assert.match((await cli('attach')).stderr, /requires --cdp/);
  const failed = await cli('attach', '--cdp=chrome-dev');
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /Could not connect to chrome-dev[\s\S]*chrome:\/\/inspect\/#remote-debugging/);
  assert.ok((await errorLogs()).includes('chrome-dev.err'));
  assert.ok(!(await errorLogs()).includes('default.err'));
  await cli('attach', '--cdp=chrome-beta', '-s=explicit');
  assert.ok((await errorLogs()).includes('explicit.err'));
  assert.ok(!(await errorLogs()).includes('chrome-beta.err'));
  assert.match((await cli('-s=nobody', 'detach')).stdout, /Browser 'nobody' is not attached\./);
});

test('show starts a loopback dashboard that kill-all stops', async t => {
  const {cli, env} = await workspaceCli(t);
  const show = async () => {
    const {stdout, stderr, code} = await cli('show');
    assert.equal(code, 0, stderr);
    const [, pid] = /### Dashboard opened with pid (\d+)\./.exec(stdout) ?? assert.fail(stdout);
    return {pid:Number(pid), url:/Listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)?.[1] ?? assert.fail(stdout)};
  };
  const first = await show();
  assert.equal((await show()).pid, first.pid);
  assert.equal((await fetch(first.url)).status, 200);
  const rebound = await new Promise(done => get(first.url, {headers:{host:'example.com'}}, done));
  rebound.resume();
  assert.equal(rebound.statusCode, 403);

  env.PWTEST_KILL_ALL_PID_FILTER_FOR_TEST = '1';
  assert.match((await cli('kill-all')).stdout, /No daemon processes found/);
  env.PWTEST_KILL_ALL_PID_FILTER_FOR_TEST = String(first.pid);
  const killed = await cli('kill-all');
  assert.match(killed.stdout, new RegExp(`Killed daemon process ${first.pid}\nKilled 1 daemon process\\.`));
  await until(() => !alive(first.pid));

  const second = await show();
  assert.match((await cli('show', '--kill')).stdout, /Dashboard closed/);
  await until(() => !alive(second.pid));
  assert.match((await cli('show', '--kill')).stdout, /No dashboard is running/);
});

test('list removes stale session and server entries', async t => {
  const {cli, dir, env} = await workspaceCli(t);
  env.PWTEST_SERVER_REGISTRY = join(dir, 'registry');
  const stale = join(dir, 'daemon', 'other-workspace', 'gone.session');
  await mkdir(join(dir, 'daemon', 'other-workspace'), {recursive:true});
  await writeFile(stale, JSON.stringify({name:'gone', version:'0.0.0', socketPath:join(dir, 'gone.sock'), browser:{launchOptions:{}}}));
  await mkdir(env.PWTEST_SERVER_REGISTRY);
  await writeFile(join(env.PWTEST_SERVER_REGISTRY, 'stale-1'), JSON.stringify({browser:{guid:'stale-1'}, endpoint:join(dir, 'stale.sock')}));
  await writeFile(join(env.PWTEST_SERVER_REGISTRY, 'unrelated'), '{}');
  assert.match((await cli('list')).stdout, /no browsers/);
  assert.ok(!existsSync(stale));
  assert.deepEqual(await readdir(env.PWTEST_SERVER_REGISTRY), ['unrelated']);
});

test('close logs a graceful shutdown and idle timeout removes the session', async t => {
  const {cli, dir, env} = await workspaceCli(t);
  Object.assign(env, {DEBUG:'pw:browser', DEBUG_FILE:join(dir, 'daemon.log')});
  const {pid} = JSON.parse((await cli('--json', 'open')).stdout);
  assert.match((await cli('close', '--all')).stdout + (await cli('list')).stdout, /no browsers/);
  await until(() => !alive(pid));
  const log = await readFile(env.DEBUG_FILE, 'utf8');
  assert.match(log, /<gracefully close start>/);
  assert.doesNotMatch(log, /<forcefully close>/);

  const idle = JSON.parse((await cli('--json', 'open', '--idle-timeout=1000')).stdout);
  await until(() => !alive(idle.pid));
  assert.deepEqual((await readdir(join(dir, 'daemon'), {recursive:true})).filter(file => file.endsWith('.session')), []);
});

test('attach over CDP drives an external browser and detach leaves it running', async t => {
  const executable = process.env.CHROMIUM;
  if (!executable) return t.skip('Set CHROMIUM to a Chromium executable');
  const config = await mkdtemp(join(tmpdir(), 'pwb-external-'));
  const profile = join(config, 'google-chrome-unstable');
  const server = createServer((_, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<title>Title</title>Hello, world!');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const external = spawn(executable, ['--headless', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', url], {stdio:'ignore'});
  t.after(async () => {
    external.kill();
    if (external.exitCode === null && external.signalCode === null) await once(external, 'exit');
    server.closeAllConnections();
    server.close();
    await rm(config, {recursive:true, force:true, maxRetries:10});
  });
  const port = await until(async () => (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]);
  const endpoint = 'http://127.0.0.1:' + port;
  const pages = async () => (await (await fetch(endpoint + '/json/list')).json()).filter(target => target.type === 'page').map(target => target.url);
  await until(async () => (await pages()).includes(url));
  const {cli, dir} = await workspaceCli(t, {CHROME_CONFIG_HOME:config});

  await writeFile(join(dir, 'config.ini'), '\nbrowser.isolated=false\n');
  const attached = await cli('attach', '--cdp=' + endpoint, '--config=config.ini');
  assert.equal(attached.code, 0, attached.stderr);
  assert.match(attached.stdout, /### Session `default` created/);
  assert.match(attached.stdout, /Page Title: Title/);
  assert.match((await cli('list')).stdout, /- default:\n  - status: open\n  - browser-type: chromium \(attached\)/);
  assert.match((await cli('eval', 'document.body.textContent')).stdout, /Hello, world!/);

  assert.match((await cli('tracing-start')).stdout, /Trace recording started/);
  await cli('reload');
  const stopped = (await cli('tracing-stop')).stdout;
  const stamp = /trace-(\d+)\.trace/.exec(stopped)?.[1] ?? assert.fail(stopped);
  for (const file of [`trace-${stamp}.trace`, `trace-${stamp}.network`, 'resources'])
    assert.ok(existsSync(join(dir, '.playwright-cli', 'traces', file)), file);

  assert.match((await cli('detach')).stdout, /Browser 'default' detached/);
  assert.doesNotMatch((await cli('list')).stdout, /default/);
  assert.equal(external.exitCode, null);
  assert.deepEqual(await pages(), [url]);

  // By channel name, through the port file of the running browser.
  const byChannel = await cli('attach', '--cdp=chrome-dev');
  assert.equal(byChannel.code, 0, byChannel.stderr);
  assert.match((await cli('-s=chrome-dev', 'eval', 'document.title')).stdout, /Title/);
  assert.match((await cli('-s=chrome-dev', 'close')).stdout, /closed/);
  assert.deepEqual(await pages(), [url]);

  assert.equal((await cli('open')).code, 0);
  const refused = await cli('detach');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /session 'default' was not attached[\s\S]*close/);
});

function environment(t, values) {
  const saved = Object.keys(values).map(key => [key, process.env[key]]);
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
}

test('server registry lists live servers, prunes dead ones and finds by title', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pwb-registry-'));
  environment(t, {PWTEST_SERVER_REGISTRY:dir});
  const live = createServer().listen(0, '127.0.0.1');
  await once(live, 'listening');
  t.after(async () => { live.close(); await rm(dir, {recursive:true, force:true}); });
  const descriptor = (title, endpoint, workspaceDir) => JSON.stringify({title, endpoint, workspaceDir,
    playwrightVersion:'1.2.3', browser:{guid:title, browserName:'chromium', launchOptions:{}}});
  await writeFile(join(dir, 'a'), descriptor('live\x1b[31m', `ws://127.0.0.1:${live.address().port}/x`, join(dir, 'workspace1')));
  await writeFile(join(dir, 'b'), descriptor('dead', join(dir, 'dead.sock')));
  await writeFile(join(dir, 'unrelated'), '{}');
  const servers = await listServers();
  assert.deepEqual((await readdir(dir)).sort(), ['a', 'unrelated']);
  assert.equal(renderServers(servers, dir).join('\n'), '### Browser servers available for attach\nworkspace1:\n' +
    '- browser "live":\n  - browser: chromium\n  - version: v1.2.3\n  - data-dir: <in-memory>\n' +
    '  - run `playwright-cli attach "live"` to attach');
  assert.equal((await findServer('live\x1b[31m')).title, 'live\x1b[31m');
  await assert.rejects(findServer('dead'), /no browser server named 'dead'/);
});

test('channel listing names profiles only when scanning is allowed', {skip:process.platform !== 'linux'}, async t => {
  const config = await mkdtemp(join(tmpdir(), 'pwb-channels-'));
  t.after(() => rm(config, {recursive:true, force:true}));
  const data = join(config, 'google-chrome');
  await mkdir(join(data, 'Profile 1'), {recursive:true});
  await writeFile(join(data, 'Local State'), JSON.stringify({profile:{info_cache:{'Profile 1':{name:'Work'}}}}));
  environment(t, {CHROME_CONFIG_HOME:config, PWTEST_CLI_CHANNEL_SCAN_DISABLED_FOR_TEST:'1'});
  assert.equal(channelListing(), '');
  process.env.PWTEST_CLI_CHANNEL_SCAN_DISABLED_FOR_TEST = '';
  assert.match(channelListing(), /### Browsers available to attach\n- chrome:\n  - data-dir: .*\n[\s\S]*- chrome - Work:/);
  assert.match(extensionError('extension://chrome/Profile 1'), /^Error: Playwright Extension not found in ".*Profile 1"/);
  assert.match(extensionError('extension://chrome/../..'), /not supported/);
});

// These need the wiring in cli/main.js.
const wired = readFileSync(main, 'utf8').includes('findServer');

test('CLI lists and attaches to a bound browser server', {skip:!wired || !process.env.CHROMIUM, timeout:90000}, async t => {
  const {cli, dir, env} = await workspaceCli(t);
  env.PWTEST_SERVER_REGISTRY = join(dir, 'registry');
  environment(t, {PWTEST_SERVER_REGISTRY:env.PWTEST_SERVER_REGISTRY});
  const browser = await chromium.launch();
  t.after(() => browser.close());
  await browser.bind('foobar', {workspaceDir:'workspace1'});
  assert.match((await cli('list', '--all')).stdout, /### Browser servers available for attach\nworkspace1:\n- browser "foobar":/);
  const refused = await cli('attach', 'foobar');
  assert.match(refused.stderr, /Error: unable to connect to a browser that does not have any contexts/);
  const page = await browser.newPage();
  await page.setContent('<title>My Page</title>');
  const attached = await cli('attach', 'foobar');
  assert.equal(attached.code, 0, attached.stderr);
  assert.match(attached.stdout, /### Session `foobar` created, attached to `foobar`\./);
  assert.match(attached.stdout, /Page Title: My Page/);
  assert.match((await cli('list', '--all')).stdout, /- foobar:\n  - status: open\n  - browser-type: chromium \(attached\)\n\n### Browser servers/);
  await cli('-s', 'foobar', 'eval', 'document.title = "From CLI"');
  assert.equal(await page.title(), 'From CLI');
  assert.match((await cli('-s', 'foobar', 'close')).stdout, /closed/);
  assert.equal(await page.title(), 'From CLI');
});

test('concurrent dashboard starts share a process and a live session view', {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
  const {cli, dir, env} = await workspaceCli(t);
  env.PWTEST_SERVER_REGISTRY = join(dir, 'registry');
  const opened = await cli('-s=review', 'open', 'about:blank');
  assert.equal(opened.code, 0, opened.stderr);
  const show = async () => {
    const result = await cli('show', '--json');
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const [first, second] = await Promise.all([show(), show()]);
  assert.equal(first.pid, second.pid);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(first.url);
    const session = page.getByRole('region', {name:'Session review'});
    await session.getByRole('option').waitFor({state:'visible', timeout:5000});
    assert.equal(await session.getByRole('option').textContent(), 'about:blank');
    await cli('-s=review', 'close');
    await session.waitFor({state:'detached', timeout:5000});
  } finally { await browser.close(); }
});

test('open resolves mobile emulation without changing the engine or later sessions', async () => {
  const {resolveConfig} = await import('../cli/config.js');
  const cwd = await mkdtemp(join(tmpdir(), 'blood-cli-device-'));
  try {
    const config = options => resolveConfig({cwd, options:{browser:'chromium', ...options}}).browser;
    const pixel = config({mobile:true});
    assert.equal(pixel.contextOptions.viewport.width, 360);
    assert.equal(pixel.contextOptions.hasTouch, true);
    assert.equal(pixel.contextOptions.isMobile, true);
    const iphone = config({device:'iPhone 15'});
    assert.equal(iphone.browserName, 'chromium');
    assert.equal(iphone.contextOptions.viewport.width, 393);
    assert.equal(config({}).contextOptions.viewport.width, 1280);
    assert.throws(() => config({device:'__proto__'}), /Unknown device/);
  } finally { await rm(cwd, {recursive:true, force:true}); }
});
