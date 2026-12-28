import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { forwardableArgs, resolveClientOptions, resolveConfig } from './reference-mcp-config.mjs';
import { DriverProcess } from './reference-mcp-http.mjs';

const top = mkdtempSync(join(tmpdir(), 'mcp-config-'));
try {
  const cwd = join(top, 'test'), origin = 'http://localhost:1234';
  mkdirSync(join(cwd, 'config'), {recursive:true});
  const run = (options = {}, extra = {}) => resolveConfig(options, {origin, cwd, browser:'chromium', ...extra});
  const rejects = (options, pattern, extra) => assert.throws(() => run(options, extra), pattern);

  // An ordinary client keeps the driver's initial context.
  assert.deepEqual(run(), {browser:'chromium', config:{origin, timeout:10000, network:false, storage:false, testing:false, vision:false, pdf:false}});
  assert.equal(run({noTimeoutForTest:true}).config.timeout, 5000);
  assert.equal(run({config:{capabilities:['core', 'storage']}}).config.storage, true);

  assert.deepEqual(run({args:['--device', 'iPhone 15']}).config.context.viewport, {width:393, height:659});
  assert.equal(run({args:['--mobile']}).config.context.viewport.width, 360);
  assert.equal(run({args:['--mobile']}, {browser:'webkit'}).config.context.viewport.width, 402);
  assert.equal(run({args:['--mobile', '--viewport-size=480x640']}).config.context.viewport.width, 480);
  rejects({args:['--device=unknown']}, /Invalid MCP setting/);
  rejects({args:['--mobile']}, /unsupported/i, {browser:'firefox'});

  assert.equal(run({args:['--timeout-navigation=1234']}).config.navigationTimeout, 1234);
  assert.equal(run({args:['--caps=pdf']}).config.pdf, true);
  assert.equal(run({config:{outputDir:join(cwd, 'output')}}).outputDir, 'output');

  // File, then environment, then command line. CLI capabilities replace the file's.
  const viewport = {width:800, height:600};
  const layered = {noTimeoutForTest:true, config:{timeouts:{action:1}, testIdAttribute:'file', browser:{contextOptions:{viewport, locale:'de-DE'}}},
    env:{PLAYWRIGHT_MCP_TIMEOUT_ACTION:'2', PLAYWRIGHT_MCP_TEST_ID_ATTRIBUTE:'env'}, args:['--timeout-action=3', '--viewport-size', '640x480']};
  const {config} = run(layered);
  assert.equal(config.timeout, 3);
  assert.equal(config.testId, 'env');
  assert.deepEqual(config.context, {viewport:{width:640, height:480}, locale:'de-DE', noDefaults:true});
  const caps = run({config:{capabilities:['storage']}, args:['--caps=testing', '--vision']}, {caps:['network']}).config;
  assert.deepEqual([caps.storage, caps.testing, caps.vision, caps.network], [false, true, true, true]);

  const dark = run({config:{browser:{contextOptions:{colorScheme:'dark'}}}}).config;
  assert.deepEqual(dark.media, {colorScheme:'dark'});
  assert.equal(dark.context.mediaOptions, '{"colorScheme":"dark"}');

  // The command line's browser wins over the file's.
  const firefox = {config:{browser:{browserName:'firefox'}}};
  assert.equal(run(firefox).browser, 'chromium');
  assert.equal(run(firefox, {browser:''}).browser, 'firefox');

  // Paths in a config file are relative to it. A BOM is allowed.
  const state = {origins:[{origin, localStorage:[{name:'a', value:'b'}]}]};
  writeFileSync(join(cwd, 'config/state.json'), JSON.stringify(state));
  writeFileSync(join(cwd, 'config/config.json'), '\uFEFF' + JSON.stringify({browser:{isolated:true, contextOptions:{storageState:'state.json'}}}));
  for (const args of [['--config', join(cwd, 'config/config.json')], ['--config=config/config.json']])
    assert.deepEqual(run({args}).config.storageState, {cookies:[], ...state, clear:false});

  // No reads outside the test directory, directly or through links.
  writeFileSync(join(top, 'secret.json'), '{}');
  symlinkSync(join(top, 'secret.json'), join(cwd, 'link.json'));
  symlinkSync(top, join(cwd, 'dir'));
  rejects({args:['--config=../secret.json']}, /outside the test directory/);
  rejects({args:['--storage-state', join(top, 'secret.json')]}, /outside the test directory/);
  rejects({args:['--config=dir/secret.json']}, /outside the test directory/);
  rejects({args:['--config=link.json']}, /ELOOP/);

  const withState = storageState => ({config:{browser:{contextOptions:{storageState}}}});
  rejects(withState({origins:[{origin:'https://example.com'}]}), /local fixture origin/);
  rejects(withState({origins:[{origin, indexedDB:[]}]}), /origins\.indexedDB/);
  rejects(withState({cookies:[{name:1}]}), /cookies\.name/);

  for (const [options, pattern] of [
    [{cwd:'/'}, /outside the test directory/], [{cwd:'missing'}, /cwd/], [{cwd:'dir'}, /outside the test directory/],
    [{roots:'x'}, /roots/], [{roots:[{uri:1}]}, /roots/], [{omitArgs:'--x'}, /omitArgs/], [{extra:1}, /client option: extra/],
    [{args:['--constructor=x']}, /--constructor/], [{args:['stray']}, /stray/], [{args:['--config']}, /--config/],
    [{args:['--cdp-endpoint=x']}, /cdpEndpoint/], [{args:['--extension']}, /--extension/],
    [{args:['--allow-unrestricted-file-access']}, /--allow-unrestricted-file-access/],
    [{args:['--no-sandbox=1']}, /--no-sandbox/], [{args:['--grant-permissions']}, /--grant-permissions/],
    [{args:['--caps=unknown']}, /unknown/], [{args:['--viewport-size=big']}, /viewport/], [{args:['--timeout-action=0x9']}, /action/],
    [{args:['--idle-timeout=-1']}, /idleTimeout/], [{args:['--port=70000']}, /port/], [{args:['--codegen=ruby']}, /codegen/],
    [{args:['--output-mode=pipe']}, /outputMode/], [{args:['--proxy-server=example.com:1']}, /loopback/],
    [{args:['--user-data-dir=../profile']}, /outside the test directory/],
    [{args:['--user-data-dir=dir/profile']}, /outside the test directory/],
    [{args:['--secrets=../secret.json']}, /outside the test directory/],
    [{args:['--init-script=../secret.json']}, /outside the test directory/],
    [{args:['--init-page=link.json']}, /ELOOP/], [{args:['--init-script=absent.js']}, /ENOENT/],
    [{env:{NODE_OPTIONS:'--require=x'}}, /variable: NODE_OPTIONS/], [{env:{PLAYWRIGHT_MCP_CDP_ENDPOINT:'x'}}, /cdpEndpoint/],
    [{env:{PLAYWRIGHT_MCP_CONSTRUCTOR:'x'}}, /CONSTRUCTOR/], [{env:{PLAYWRIGHT_MCP_HEADLESS:'maybe'}}, /HEADLESS/],
    [{env:{PW_LANG_NAME:'ruby'}}, /PW_LANG_NAME/], [{env:{PLAYWRIGHT_MCP_TIMEOUT_NAVIGATION:'bad'}}, /navigation/],
    [{config:{timeouts:{navigation:-1}}}, /timeouts\.navigation/], [{config:{outputDir:'../outside'}}, /outside the test directory/],
    [{config:{outputDir:'.'}}, /outputDir/], [{config:{outputDir:'dir/out'}}, /outside the test directory/],
    [{config:{allowUnrestrictedFileAccess:'yes'}}, /allowUnrestrictedFileAccess/],
    [{config:{browser:{cdpEndpoint:'x'}}}, /cdpEndpoint/], [{config:{browser:{remoteEndpoint:'x'}}}, /remoteEndpoint/],
    [{config:{browser:{launchOptions:{env:{}}}}}, /launchOptions\.env/], [{config:{browser:{launchOptions:{args:'x'}}}}, /launchOptions\.args/],
    [{config:{browser:{contextOptions:{recordHar:{}}}}}, /contextOptions\.recordHar/],
    [{config:{browser:{contextOptions:{viewport:null}}}}, /viewport/], [{config:JSON.parse('{"__proto__":{}}')}, /__proto__/],
    [{config:'{,}'}, /Expected JSON/], [{config:'nonsense'}, /Expected JSON/], [{config:{}, args:['--config=x']}, /once/],
    [{config:'a = 1\nnonsense'}, /INI line.*line 2/], [{config:'__proto__.x = 1'}, /INI line/],
    [{config:'browser.constructor.x = 1'}, /INI line/], [{config:'unknown.key = 1'}, /setting: unknown/],
    [{config:'saveSession = yes'}, /saveSession/],
  ]) rejects(options, pattern);
  rejects({config:{browser:{contextOptions:{isMobile:true}}}}, /isMobile in Firefox/, {browser:'firefox'});

  // Every recorded setting is named as unenforced, and defaults add nothing.
  const extra = options => {
    const {origin:_, timeout, network, storage, testing, vision, pdf, unenforced = [], ...rest} = run(options).config;
    return {rest, unenforced};
  };
  assert.deepEqual(extra({args:['--headless', '--isolated', '--sandbox', '--codegen=typescript']}), {rest:{}, unenforced:[]});
  mkdirSync(join(cwd, 'scripts'));
  for (const name of ['a.js', 'b.js', 'page.ts']) writeFileSync(join(cwd, 'scripts', name), '');
  writeFileSync(join(cwd, '.env'), '# comment\nA=1\nexport B="two words" \nEMPTY=\nC=x # trailing\n');
  const script = name => join(realpathSync(cwd), 'scripts', name);
  for (const [args, expected] of [
    [['--grant-permissions', 'geolocation', 'clipboard-read,clipboard-write'], {grantPermissions:['geolocation', 'clipboard-read', 'clipboard-write']}],
    [['--init-script=scripts/a.js', '--init-script', 'scripts/b.js'], {initScript:[script('a.js'), script('b.js')]}],
    [['--init-page', 'scripts/page.ts'], {initPage:[script('page.ts')]}],
    [['--idle-timeout=500'], {idleTimeout:500}], [['--idle-timeout', '0'], {idleTimeout:0}],
    [['--output-max-size=5000'], {outputMaxSize:5000}], [['--output-mode=stdout'], {outputMode:'stdout'}],
    [['--no-sandbox'], {sandbox:false}], [['--headed'], {headed:true}],
    [['--executable-path', 'bogus'], {executablePath:'bogus'}],
    [['--user-data-dir=profile'], {userDataDir:join(realpathSync(cwd), 'profile')}],
    [['--redact-url-params=code,access_token'], {redactUrlParams:['code', 'access_token']}],
    [['--secrets', '.env'], {secrets:{A:'1', B:'two words', C:'x'}}],
    [['--save-trace'], {saveTrace:true}], [['--save-video'], {saveVideo:true}],
    [['--save-video', '320x240'], {saveVideo:{width:320, height:240}}], [['--save-video=320x240'], {saveVideo:{width:320, height:240}}],
    [['--blocked-origins=https://a.test;https://b.test'], {blockedOrigins:['https://a.test', 'https://b.test']}],
    [['--allowed-origins', 'https://a.test'], {allowedOrigins:['https://a.test']}],
    [['--allowed-hosts=*'], {allowedHosts:['*']}], [['--host=0.0.0.0', '--port=0'], {host:'0.0.0.0', port:0}],
    [['--ignore-https-errors'], {ignoreHTTPSErrors:true}], [['--codegen=python'], {codegen:'python'}],
    [['--console-level=debug'], {consoleLevel:'debug'}], [['--image-responses=omit'], {imageResponses:'omit'}],
    [['--file-paths=absolute'], {filePaths:'absolute'}], [['--ignore-roots'], {ignoreRoots:true}],
    [['--shared-browser-context'], {sharedBrowserContext:true}], [['--block-service-workers'], {serviceWorkers:'block'}],
    [['--no-webmcp'], {webmcp:false}], [['--timeout-settle=0'], {settleTimeout:0}], [['--timeout-expect=7'], {expectTimeout:7}],
    [['--proxy-bypass=.test'], {}],
  ]) {
    const {rest, unenforced} = extra({args});
    assert.deepEqual(rest, expected, args.join(' '));
    const enforced = ['secrets', 'redactUrlParams', 'codegen', 'idleTimeout', 'executablePath', 'userDataDir'];
    assert.deepEqual(unenforced, Object.keys(expected).length ? Object.keys(expected).filter(key => !enforced.includes(key)) : ['proxy.bypass'], args.join(' '));
  }
  assert.equal(run({args:['--snapshot-mode=none']}).config.snapshot, 'none');

  const all = ['core', 'core-install', 'tabs', 'pdf', 'history', 'wait', 'files', 'install', 'testing', 'vision', 'tracing',
    'devtools', 'config', 'storage', 'network'];
  for (const options of [{config:{capabilities:all}}, {args:['--caps=' + all.join(',')]}, {env:{PLAYWRIGHT_MCP_CAPS:all.join(',')}}]) {
    const result = run(options).config;
    for (const cap of all.filter(name => !name.startsWith('core'))) assert.equal(result[cap], true, cap);
    assert.deepEqual(result.unenforced, ['history', 'files', 'install', 'tracing', 'devtools', 'config'].map(cap => 'capabilities.' + cap));
  }

  // The proxy is enforced by the driver's context. CLI replaces the file's as a whole.
  const proxied = run({config:{browser:{contextOptions:{proxy:{server:'http://unreachable.test:1', username:'u'}}}}},
    {args:['--proxy-server=http://user:se%40cret@localhost:8080', '--proxy-bypass=a.test, b.test']}).config;
  assert.deepEqual(proxied.context.proxy, {server:'http://localhost:8080', bypass:'a.test,b.test', username:'user',
    password:'se@cret', host:'localhost', port:8080});
  assert.equal(proxied.unenforced, undefined);
  assert.equal(run({config:{browser:{launchOptions:{proxy:{server:'127.0.0.1:3128'}}}}}).config.context.proxy.port, 3128);

  const nested = run({config:{secrets:{K:'v'}, console:{level:'error'}, server:{host:'localhost'}, timeouts:{idle:6789, expect:2},
    network:{allowedOrigins:['https://a.test']}, grantPermissions:['geolocation'], sandbox:false, initScript:['scripts/a.js'],
    browser:{isolated:false, userDataDir:'profile', launchOptions:{headless:false, args:['--enable-features=A,B'], channel:'chrome'},
      contextOptions:{javaScriptEnabled:false, geolocation:{latitude:1, longitude:2}}}}}).config;
  assert.deepEqual(nested.launchArgs, ['--enable-features=A,B']);
  assert.deepEqual([nested.idleTimeout, nested.expectTimeout, nested.sandbox, nested.isolated, nested.javaScriptEnabled],
    [6789, 2, false, false, false]);
  assert.deepEqual(nested.initScript, [script('a.js')]);
  assert.equal(nested.headed, true);

  assert.equal(run({config:{allowUnrestrictedFileAccess:true}}).config.allowUnrestrictedFileAccess, true);
  assert.equal(run({config:{allowUnrestrictedFileAccess:false}}).config.allowUnrestrictedFileAccess, undefined);

  // Client options.
  const client = run({cwd:'scripts', roots:[{name:'r', uri:'file:///r'}], rootsResponseDelay:5, args:['--init-script=a.js'],
    env:{DEBUG:'pw:mcp:test'}});
  assert.deepEqual([client.cwd, client.roots, client.rootsResponseDelay, client.debug],
    [join(realpathSync(cwd), 'scripts'), [{name:'r', uri:'file:///r'}], 5, 'pw:mcp:test']);
  assert.deepEqual(client.config.initScript, [script('a.js')]);
  assert.deepEqual(extra({args:['--headed', '--no-sandbox'], omitArgs:['--no-sandbox']}).rest, {headed:true});
  assert.equal(resolveClientOptions({omitArgs:['--config']}, {cwd}).omitArgs[0], '--config');

  // Environment variables, below the command line.
  const env = run({env:{PW_LANG_NAME:'python', PLAYWRIGHT_MCP_TIMEOUT_ACTION:'', PLAYWRIGHT_MCP_HEADLESS:'false',
    PLAYWRIGHT_MCP_SANDBOX:'0', PLAYWRIGHT_MCP_ISOLATED:'true', PLAYWRIGHT_MCP_GRANT_PERMISSIONS:'geolocation',
    PLAYWRIGHT_MCP_SECRETS_FILE:'.env', PLAYWRIGHT_MCP_EXECUTABLE_PATH:'/nonexistent', PLAYWRIGHT_MCP_PING_TIMEOUT_MS:'0',
    PLAYWRIGHT_BROWSERS_PATH:'x', HOME:'x', DEBUG_COLORS:'0'}}).config;
  assert.deepEqual([env.codegen, env.headed, env.sandbox, env.isolated, env.grantPermissions, env.secrets.A, env.executablePath],
    ['python', true, false, undefined, ['geolocation'], '1', '/nonexistent']);
  assert.ok(['env.PLAYWRIGHT_BROWSERS_PATH', 'env.HOME', 'env.PLAYWRIGHT_MCP_PING_TIMEOUT_MS'].every(name => env.unenforced.includes(name)));
  assert.equal(run({env:{PW_LANG_NAME:'python'}, args:['--codegen=java']}).config.codegen, 'java');
  assert.equal(run({env:{PLAYWRIGHT_MCP_CONFIG:'config/config.json'}}).config.storageState.origins[0].origin, origin);

  // INI, inline and from a file. Paths are relative to the file.
  const ini = run({noTimeoutForTest:true, config:`
    ; comment
    # another
    capabilities = config, pdf
    browser.contextOptions.viewport = 640x480
    browser.contextOptions.userAgent = TestAgent/1.0
    browser.contextOptions.locale = "fr-FR"
    browser.contextOptions.bypassCSP = true
    browser.contextOptions.javaScriptEnabled = false
    browser.launchOptions.args = --enable-features=A,B
    browser.launchOptions.args = --other ; comment
    browser.launchOptions.headless = true
    browser.isolated = true
    console.level = error
    timeouts.action = 12345
    timeouts.navigation = 54321
    timeouts.idle = 6789
    server.host = localhost
    network.allowedOrigins = https://a.test;https://b.test
    redactUrlParams = token
    saveSession = true
    secrets.PASSWORD = 0123
  `}).config;
  assert.equal(ini.timeout, 12345);
  assert.equal(ini.navigationTimeout, 54321);
  assert.deepEqual(ini.context, {viewport:{width:640, height:480}, userAgent:'TestAgent/1.0', locale:'fr-FR', bypassCSP:true, noDefaults:true});
  assert.deepEqual([ini.config, ini.pdf, ini.saveSession, ini.idleTimeout, ini.consoleLevel, ini.host, ini.javaScriptEnabled],
    [true, true, true, 6789, 'error', 'localhost', false]);
  assert.deepEqual(ini.launchArgs, ['--enable-features=A,B', '--other']);
  assert.deepEqual(ini.allowedOrigins, ['https://a.test', 'https://b.test']);
  assert.deepEqual([ini.redactUrlParams, ini.secrets], [['token'], {PASSWORD:'0123'}]);

  writeFileSync(join(cwd, 'config/mcp.ini'), '\uFEFFoutputDir = artifacts\r\n[browser]\r\nuserDataDir = profile\r\n'
    + '[browser.contextOptions]\r\nstorageState = state.json\r\n');
  const file = run({args:['--config=config/mcp.ini']});
  assert.equal(file.outputDir, 'config/artifacts');
  assert.equal(file.config.userDataDir, join(realpathSync(cwd), 'config/profile'));
  assert.deepEqual(file.config.storageState.origins, state.origins);
  // A .json name may hold INI text, as the upstream fixture writes it.
  writeFileSync(join(cwd, 'ini.json'), 'timeouts.navigation = 7');
  assert.equal(run({args:['--config=ini.json']}).config.navigationTimeout, 7);
  // A profile path in a config file with a BOM stays relative to that file.
  writeFileSync(join(cwd, 'config/profile.json'), '\uFEFF' + JSON.stringify({browser:{userDataDir:'bom-profile'}}));
  const bom = run({args:['--config=config/profile.json', '--idle-timeout=500', '--executable-path=missing']}).config;
  assert.deepEqual([bom.userDataDir, bom.idleTimeout, bom.executablePath, bom.unenforced],
    [join(realpathSync(cwd), 'config/bom-profile'), 500, 'missing', undefined]);

  // CDP endpoints are loopback only, from every source.
  for (const endpoint of ['http://localhost:9222', 'http://127.0.0.1:9222', 'ws://[::1]:9222/devtools/browser/x']) {
    const result = run({args:['--cdp-endpoint=' + endpoint]}).config;
    assert.deepEqual([result.cdpEndpoint, result.unenforced], [endpoint, undefined]);
  }
  for (const endpoint of ['http://example.com:9222', 'http://10.0.0.1:9222', 'ws://0.0.0.0:9222', 'http://localhost.example.com:9222',
    'http://127.0.0.1.example.com:9222', 'http://localhost', 'http://user:pass@localhost:9222', 'file:///tmp/x'])
    for (const options of [{args:['--cdp-endpoint=' + endpoint]}, {config:{browser:{cdpEndpoint:endpoint}}},
      {env:{PLAYWRIGHT_MCP_CDP_ENDPOINT:endpoint}}])
      rejects(options, /cdpEndpoint/);
  assert.deepEqual(run({args:['--cdp-endpoint=http://localhost:1', '--cdp-header', 'A: b:c', '--cdp-header', 'X-Empty']}).config.cdpHeaders,
    {A:'b:c', 'X-Empty':''});
  rejects({args:['--cdp-endpoint=http://localhost:1', '--device=Pixel 5']}, /Device emulation is not supported with cdpEndpoint/);
  rejects({args:['--cdp-endpoint=http://localhost:1']}, /cdpEndpoint in firefox/, {browser:'firefox'});
  const cli = fileURLToPath(new URL('./reference-mcp-config.mjs', import.meta.url));
  const refused = spawnSync(process.execPath, [cli, '--device=Pixel 5', '--cdp-endpoint=http://localhost:1234']);
  assert.equal(refused.status, 1);
  assert.match(String(refused.stderr), /Device emulation is not supported with cdpEndpoint\./);

  // Launch settings cannot reach a browser which is already running.
  assert.deepEqual(run({config:{browser:{cdpEndpoint:'http://localhost:1', launchOptions:{args:['--site-per-process']}}}}).config.unenforced, ['launchArgs']);

  // Isolated contexts never use a profile. Only accepted switches are forwarded.
  assert.equal(run({args:['--isolated', '--user-data-dir=profile']}).config.userDataDir, undefined);
  assert.equal(run({config:{browser:{launchOptions:{args:['--enable-features=WebMCP']}}}}).config.unenforced, undefined);
  assert.equal(run({config:{browser:{launchOptions:{ignoreDefaultArgs:['--password-store=basic']}}}}).config.unenforced, undefined);
  assert.deepEqual(forwardableArgs(['--enable-features=WebMCP', '--site-per-process', '--no-sandbox', '--disable-web-security',
    '--remote-debugging-port=9222', '--enable-features=Other', '--user-data-dir=/x']), ['--enable-features=WebMCP', '--site-per-process']);

  // The HTTP server starts its own driver and must keep the sandbox as well.
  const fake = join(top, 'driver.mjs');
  writeFileSync(fake, `#!${process.execPath}\nconsole.error(process.env.BLOOD_BROWSER_SETUP);\n`, {mode:0o755});
  const proc = new DriverProcess({driverPath:fake, browser:'chromium', browserExecutable:process.execPath, cwd:top,
    config:{launchArgs:['--no-sandbox', '--disable-setuid-sandbox', '--no-zygote', '--single-process', '--remote-debugging-port=0']}});
  await new Promise(resolve => proc.child.once('close', resolve));
  assert.deepEqual(JSON.parse(proc.stderr).args, ['--remote-debugging-port=0']);
  console.log('MCP reference configuration passed');
} finally { rmSync(top, {recursive:true, force:true}); }
