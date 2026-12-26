import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from './reference-mcp-config.mjs';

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
    [{cwd:'/'}, /client option: cwd/], [{roots:[]}, /client option: roots/], [{omitArgs:[]}, /client option: omitArgs/],
    [{args:['--no-sandbox']}, /--no-sandbox/], [{args:['--user-data-dir=x']}, /--user-data-dir/],
    [{args:['--executable-path', 'x']}, /--executable-path/], [{args:['--proxy-server=x']}, /--proxy-server/],
    [{args:['--constructor=x']}, /--constructor/], [{args:['stray']}, /stray/], [{args:['--config']}, /--config/],
    [{args:['--caps=unknown']}, /unknown/], [{args:['--viewport-size=big']}, /viewport/], [{args:['--timeout-action=0x9']}, /action/],
    [{env:{DEBUG:'1'}}, /variable: DEBUG/], [{env:{PLAYWRIGHT_MCP_TIMEOUT_NAVIGATION:'bad'}}, /navigation/],
    [{config:{timeouts:{navigation:-1}}}, /timeouts\.navigation/], [{config:{outputDir:'../outside'}}, /outputDir/],
    [{config:{allowUnrestrictedFileAccess:true}}, /allowUnrestrictedFileAccess/],
    [{config:{browser:{userDataDir:'x'}}}, /userDataDir/], [{config:{browser:{isolated:false}}}, /isolated=false/],
    [{config:{browser:{cdpEndpoint:'x'}}}, /cdpEndpoint/], [{config:{browser:{launchOptions:{args:[]}}}}, /launchOptions\.args/],
    [{config:{browser:{launchOptions:{chromiumSandbox:false}}}}, /chromiumSandbox=false/],
    [{config:{browser:{contextOptions:{proxy:{}}}}}, /contextOptions\.proxy/],
    [{config:{browser:{contextOptions:{viewport:null}}}}, /viewport/], [{config:JSON.parse('{"__proto__":{}}')}, /__proto__/],
    [{config:'{,}'}, /Expected JSON/], [{config:{}, args:['--config=x']}, /once/],
  ]) rejects(options, pattern);
  rejects({config:{browser:{contextOptions:{isMobile:true}}}}, /isMobile in Firefox/, {browser:'firefox'});
  console.log('MCP reference configuration passed');
} finally { rmSync(top, {recursive:true, force:true}); }
