// Allowlisted MCP configuration for the reference harness. A setting is mapped to
// something Blood enforces, recorded and named in `config.unenforced`, or
// rejected by name. Nothing here runs a command or weakens the browser sandbox.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkLaunchArgs } from '../client/attachment.js';
import { checkEndpoint } from '../client/cdp-endpoint.js';
import { devices } from '../client/third_party/device-descriptors.js';
import { driverProxy, normalizeProxySettings } from '../client/proxy.js';
import { isIni, parseIni } from './reference-mcp-ini.mjs';
import { dirname, resolve, sep } from 'node:path';

const unsupported = name => { throw Error('Unsupported MCP setting: ' + name); };
const invalid = name => { throw Error('Invalid MCP setting: ' + name); };

function record(value, name) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(name);
  return Object.entries(value);
}
const text = (value, name) => typeof value === 'string' && value ? value : invalid(name);
const bool = (value, name) => typeof value === 'boolean' ? value : invalid(name);
const oneOf = (...values) => (value, name) => values.includes(value) ? value : invalid(name);
const integer = max => (value, name) => Number.isInteger(value) && value > 0 && value <= max ? value : invalid(name);
const count = (value, name) => Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? value : invalid(name);
const texts = (value, name) => Array.isArray(value) ? value.map(item => text(item, name)) : invalid(name);
const textList = (value, name) => typeof value === 'string' ? [text(value, name)] : texts(value, name);
const strings = (value, name) => {
  for (const [, item] of record(value, name)) if (typeof item !== 'string') invalid(name);
  return {...value};
};

// Only loopback CDP endpoints with an explicit port are ever contacted.
const cdpEndpoint = (value, name) => {
  try { checkEndpoint(text(value, name), ['http:', 'https:', 'ws:', 'wss:']); }
  catch (error) { throw Error('Invalid MCP setting: ' + name + ': ' + error.message); }
  return value;
};

// The launch arguments the harness passes to Chromium. Debugging ports,
// disabled web security and sandbox-weakening flags stay recorded only.
export const sandboxArgs = new Set(['--no-sandbox', '--disable-setuid-sandbox', '--no-zygote', '--single-process']);
export function forwardableArgs(args) {
  return args.filter(arg => {
    if (arg.startsWith('--remote-debugging-port') || arg === '--disable-web-security' || sandboxArgs.has(arg)) return false;
    try { checkLaunchArgs('chromium', [arg]); return true; }
    catch { return false; }
  });
}

const size = (value, name) => {
  const fields = Object.fromEntries(record(value, name));
  if (Object.keys(fields).sort().join() !== 'height,width') invalid(name);
  return {width:integer(8192)(fields.width, name), height:integer(8192)(fields.height, name)};
};

// Core tools are always on. The optional pdf capability requires Chromium.
const CORE = ['core', 'core-navigation', 'core-tabs', 'core-input'];
const CAPS = ['network', 'storage', 'testing', 'vision', 'pdf'];
// Reported only when requested. Those marked false have no Blood tools.
const EXTRA = {tabs:true, wait:true, history:false, files:false, install:false, tracing:false, devtools:false, config:false};
const capabilities = (value, name) => {
  if (!Array.isArray(value)) invalid(name);
  const names = value.map(cap => cap === 'core-install' ? 'install' : cap);
  for (const cap of names) if (![...CORE, ...CAPS].includes(cap) && !Object.hasOwn(EXTRA, cap)) unsupported(name + '=' + cap);
  return names.filter(cap => !CORE.includes(cap));
};

// Resolve a path that must stay inside the test's output directory.
function inside(path, {base, root, cwd}, name) {
  // macOS may spell the same output directory /var/... and /private/var/...
  const requested = resolve(base, text(path, name));
  const file = requested === cwd || requested.startsWith(cwd + sep) ? root + requested.slice(cwd.length) : requested;
  if (file !== root && !file.startsWith(root + sep)) throw Error('MCP file is outside the test directory: ' + name);
  return file;
}

// A directory may not exist yet, but no existing part of it may be a link.
function directory(path, place, name) {
  const dir = inside(path, place, name);
  let existing = dir;
  while (existing !== place.root && !lstatSync(existing, {throwIfNoEntry:false})) existing = dirname(existing);
  if (realpathSync(existing) !== existing) throw Error('MCP file is outside the test directory: ' + name);
  return dir;
}

// Read a regular file inside the test's output directory, without symlinks.
function readLocal(path, place, name) {
  const file = inside(path, place, name);
  const outside = () => { throw Error('MCP file is outside the test directory: ' + name); };
  if (file === place.root) outside();
  if (realpathSync(dirname(file)) !== dirname(file)) outside();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 1 << 20) invalid(name);
    return {file, data:readFileSync(fd, 'utf8')};
  } finally { closeSync(fd); }
}

function parse(data, name) {
  try { return JSON.parse(data.replace(/^\uFEFF/, '')); }
  catch { throw Error('Expected JSON in MCP setting: ' + name); }
}
const parseConfig = (data, name, file) => isIni(data, file) ? parseIni(data) : parse(data, name);

// Dotenv format. Empty values are ignored, as by the pinned server.
function dotenv(data) {
  const secrets = {};
  for (const line of data.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || match[1] in Object.prototype) continue;
    const value = /^(["'`])([\s\S]*)\1$/.exec(match[2])?.[2] ?? match[2].replace(/\s+#.*$/, '');
    if (value) secrets[match[1]] = value;
  }
  return secrets;
}

const COOKIE = {name:'string', value:'string', domain:'string', path:'string', expires:'number',
  httpOnly:'boolean', secure:'boolean', sameSite:'string'};
function storageState(value, name, place) {
  const state = typeof value === 'string' ? parse(readLocal(value, place, name).data, name) : value;
  const list = (items, label) => items === undefined ? [] : Array.isArray(items) ? items : invalid(label);
  for (const [key] of record(state, name)) if (!['cookies', 'origins'].includes(key)) unsupported(name + '.' + key);
  for (const cookie of list(state.cookies, name + '.cookies'))
    for (const [key, item] of record(cookie, name + '.cookies')) {
      if (!Object.hasOwn(COOKIE, key)) unsupported(name + '.cookies.' + key);
      if (typeof item !== COOKIE[key]) invalid(name + '.cookies.' + key);
    }
  for (const entry of list(state.origins, name + '.origins')) {
    for (const [key] of record(entry, name + '.origins'))
      if (!['origin', 'localStorage'].includes(key)) unsupported(name + '.origins.' + key);
    // The driver only navigates to the fixture server.
    if (entry.origin !== place.origin) throw Error('MCP storage state needs the local fixture origin');
    for (const item of list(entry.localStorage, name + '.origins.localStorage'))
      if (typeof item?.name !== 'string' || typeof item.value !== 'string') invalid(name + '.origins.localStorage');
  }
  return {cookies:state.cookies ?? [], origins:state.origins ?? []};
}

const media = {
  colorScheme: oneOf('light', 'dark', 'no-preference'), contrast: oneOf('no-preference', 'more'),
  forcedColors: oneOf('active', 'none'), reducedMotion: oneOf('reduce', 'no-preference'),
};
const context = {
  viewport:size, screen:size, locale:text, timezoneId:text, userAgent:text, isMobile:bool, hasTouch:bool, bypassCSP:bool,
  deviceScaleFactor: (value, name) => Number.isFinite(value) && value > 0 ? value : invalid(name),
};
const proxy = {server:text, bypass:text, username:text, password:text};
const files = (value, name, place) => textList(value, name).map(path => readLocal(path, place, name).file);
const outputDir = (value, name, place) => {
  const dir = directory(value, place, name);
  const parts = dir.slice(place.root.length + 1).split(sep);
  if (dir === place.root || !parts.every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part))) invalid(name);
  return parts.join(sep);
};
const directoryPath = (value, name, place) => directory(value, place, name);
const video = (value, name) => typeof value === 'boolean' ? value : size(value, name);
const oneLevel = oneOf('error', 'warning', 'info', 'debug');

const SCHEMA = {
  capabilities,
  allowUnrestrictedFileAccess: bool,
  saveSession: bool,
  saveTrace: bool,
  saveVideo: video,
  outputDir,
  outputMode: oneOf('file', 'stdout'),
  outputMaxSize: count,
  device: text,
  mobile: bool,
  testIdAttribute: text,
  snapshot: {mode:oneOf('full', 'none'), boxes:bool},
  timeouts: {action:integer(600000), navigation:integer(600000), expect:integer(600000), settle:count, idle:count},
  idleTimeout: count,
  secrets: strings,
  redactUrlParams: textList,
  grantPermissions: textList,
  initScript: files,
  initPage: files,
  executablePath: text,
  userDataDir: directoryPath,
  cdpEndpoint,
  cdpHeaders: strings,
  sandbox: bool,
  headed: bool,
  isolated: bool,
  ignoreHTTPSErrors: bool,
  ignoreRoots: bool,
  sharedBrowserContext: bool,
  webmcp: bool,
  codegen: oneOf('typescript', 'python', 'java', 'csharp', 'none'),
  imageResponses: oneOf('allow', 'omit', 'only'),
  filePaths: oneOf('relative', 'absolute'),
  console: {level:oneLevel},
  server: {host:text, port:(value, name) => count(value, name) <= 65535 ? value : invalid(name), allowedHosts:textList},
  network: {allowedOrigins:textList, blockedOrigins:textList},
  proxy,
  browser: {
    remoteEndpoint: text,
    browserName: oneOf('chromium', 'firefox', 'webkit'),
    isolated: bool,
    userDataDir: directoryPath,
    cdpEndpoint,
    cdpHeaders: strings,
    initScript: files,
    initPage: files,
    launchOptions: {headless:bool, chromiumSandbox:bool, args:texts, ignoreDefaultArgs:(value, name) =>
      typeof value === 'boolean' ? value : texts(value, name), channel:text, executablePath:text,
      downloadsPath:directoryPath, proxy},
    contextOptions: {...context, ...media, recordVideo:{dir:directoryPath, size}, storageState, proxy, permissions:textList, ignoreHTTPSErrors:bool,
      javaScriptEnabled:bool, acceptDownloads:bool, offline:bool, serviceWorkers:oneOf('allow', 'block'),
      extraHTTPHeaders:strings, geolocation:(value, name) => {
        const fields = Object.fromEntries(record(value, name));
        for (const [key, item] of Object.entries(fields))
          if (!['latitude', 'longitude', 'accuracy'].includes(key) || !Number.isFinite(item)) invalid(name);
        return fields;
      }},
  },
};

// Settings Blood only records: [config field, source names in order of
// preference, value that needs no record]. All are listed in `config.unenforced`.
const RECORDED = [
  ['expectTimeout', ['timeouts.expect']], ['settleTimeout', ['timeouts.settle']],
  ['idleTimeout', ['idleTimeout', 'timeouts.idle']],
  ['grantPermissions', ['grantPermissions', 'browser.contextOptions.permissions']],
  ['initScript', ['initScript', 'browser.initScript']], ['initPage', ['initPage', 'browser.initPage']],
  ['outputMaxSize', ['outputMaxSize']], ['outputMode', ['outputMode']], ['saveTrace', ['saveTrace'], false],
  ['saveVideo', ['saveVideo'], false],
  ['sandbox', ['sandbox', 'browser.launchOptions.chromiumSandbox'], true],
  ['headed', ['headed'], false],
  ['isolated', ['isolated', 'browser.isolated'], true],
  ['executablePath', ['executablePath', 'browser.launchOptions.executablePath']],
  ['userDataDir', ['userDataDir', 'browser.userDataDir']],
  ['cdpEndpoint', ['cdpEndpoint', 'browser.cdpEndpoint']], ['cdpHeaders', ['cdpHeaders', 'browser.cdpHeaders']],
  ['launchArgs', ['browser.launchOptions.args']], ['ignoreDefaultArgs', ['browser.launchOptions.ignoreDefaultArgs']],
  ['channel', ['browser.launchOptions.channel']], ['downloadsPath', ['browser.launchOptions.downloadsPath']],
  ['secrets', ['secrets']], ['redactUrlParams', ['redactUrlParams']],
  ['allowedOrigins', ['network.allowedOrigins']], ['blockedOrigins', ['network.blockedOrigins']],
  ['host', ['server.host']], ['port', ['server.port']], ['allowedHosts', ['server.allowedHosts']],
  ['codegen', ['codegen'], 'typescript'], ['consoleLevel', ['console.level']],
  ['imageResponses', ['imageResponses']], ['filePaths', ['filePaths']], ['ignoreRoots', ['ignoreRoots'], false],
  ['sharedBrowserContext', ['sharedBrowserContext'], false], ['webmcp', ['webmcp']],
  ['ignoreHTTPSErrors', ['ignoreHTTPSErrors', 'browser.contextOptions.ignoreHTTPSErrors'], false],
  ...['javaScriptEnabled', 'acceptDownloads', 'offline', 'serviceWorkers', 'extraHTTPHeaders', 'geolocation']
    .map(key => [key, ['browser.contextOptions.' + key]]),
];

// Recorded settings that the driver or the harness does apply.
const ENFORCED = ['secrets', 'redactUrlParams', 'codegen', 'idleTimeout', 'executablePath', 'userDataDir',
  'cdpEndpoint', 'cdpHeaders'];

// The command line or environment replaces the file's proxy as a whole.
function proxySettings(out) {
  const source = ['proxy', 'browser.contextOptions.proxy', 'browser.launchOptions.proxy']
    .find(prefix => out[prefix + '.server'] !== undefined);
  if (!source) return;
  const field = key => out[source + '.' + key];
  const given = Object.fromEntries(Object.keys(proxy).map(key => [key, field(key)]).filter(([, value]) => value !== undefined));
  let url;
  try { url = new URL(given.server.includes('://') ? given.server : 'http://' + given.server); }
  catch { invalid('proxy.server'); }
  // The harness only serves loopback fixtures, so no traffic leaves the machine.
  if (!/^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname)) throw Error('MCP proxy must be a loopback server');
  given.username ??= url.username ? decodeURIComponent(url.username) : undefined;
  given.password ??= url.password ? decodeURIComponent(url.password) : undefined;
  return JSON.parse(JSON.stringify(driverProxy(normalizeProxySettings(given))));
}

// Flatten accepted settings into `out`, so a later layer replaces single values.
function read(value, schema, place, out, prefix = '') {
  for (const [key, item] of record(value, prefix || 'config')) {
    const name = prefix ? prefix + '.' + key : key;
    if (!Object.hasOwn(schema, key)) unsupported(name);
    if (item === undefined) continue;
    if (typeof schema[key] === 'object') { read(item, schema[key], place, out, name); continue; }
    const result = schema[key](item, name, place);
    if (result !== undefined) out[name] = result;
  }
}

const number = value => /^\d+$/.test(value) ? Number(value) : NaN;
const dimensions = value => {
  const match = /^(\d+)[x,](\d+)$/.exec(value);
  return match ? {width:Number(match[1]), height:Number(match[2])} : value;
};
const items = (value, separator = ',') => value.split(separator).map(item => item.trim()).filter(Boolean);
// Each value flag is also accepted as PLAYWRIGHT_MCP_<NAME>, below the CLI.
const FLAGS = {
  'output-dir': value => ({outputDir:value}),
  'output-mode': value => ({outputMode:value}),
  'output-max-size': value => ({outputMaxSize:number(value)}),
  device: value => ({device:value}),
  browser: value => ({browser:{browserName:value}}),
  caps: value => ({capabilities:items(value)}),
  'snapshot-mode': value => ({snapshot:{mode:value}}),
  'storage-state': value => ({browser:{contextOptions:{storageState:value}}}),
  'test-id-attribute': value => ({testIdAttribute:value}),
  'timeout-navigation': value => ({timeouts:{navigation:number(value)}}),
  'timeout-action': value => ({timeouts:{action:number(value)}}),
  'timeout-expect': value => ({timeouts:{expect:number(value)}}),
  'timeout-settle': value => ({timeouts:{settle:number(value)}}),
  'idle-timeout': value => ({idleTimeout:number(value)}),
  'user-agent': value => ({browser:{contextOptions:{userAgent:value}}}),
  'viewport-size': value => ({browser:{contextOptions:{viewport:dimensions(value)}}}),
  'executable-path': value => ({executablePath:value}),
  'user-data-dir': value => ({userDataDir:value}),
  'cdp-endpoint': value => ({cdpEndpoint:value}),
  'redact-url-params': value => ({redactUrlParams:items(value)}),
  secrets: (value, place) => ({secrets:dotenv(readLocal(value, place, '--secrets').data)}),
  'allowed-origins': value => ({network:{allowedOrigins:items(value, /[;,]/)}}),
  'blocked-origins': value => ({network:{blockedOrigins:items(value, /[;,]/)}}),
  'allowed-hosts': value => ({server:{allowedHosts:items(value)}}),
  host: value => ({server:{host:value}}),
  port: value => ({server:{port:number(value)}}),
  'proxy-server': value => ({proxy:{server:value}}),
  'proxy-bypass': value => ({proxy:{bypass:value}}),
  codegen: value => ({codegen:value}),
  'console-level': value => ({console:{level:value}}),
  'image-responses': value => ({imageResponses:value}),
  'file-paths': value => ({filePaths:value}),
};
// These take several values and may repeat.
const LIST_FLAGS = {
  'grant-permissions': values => ({grantPermissions:values.flatMap(value => items(value))}),
  'init-script': values => ({initScript:values}),
  'init-page': values => ({initPage:values}),
  'cdp-header': values => ({cdpHeaders:Object.fromEntries(values.map(header => {
    const colon = header.indexOf(':');
    return colon < 0 ? [header.trim(), ''] : [header.slice(0, colon).trim(), header.slice(colon + 1).trim()];
  }))}),
};
const SWITCHES = {
  'save-session': {saveSession:true},
  'save-trace': {saveTrace:true},
  'save-video': {saveVideo:true},
  mobile: {mobile:true},
  headless: {headed:false, browser:{launchOptions:{headless:true}}},
  headed: {headed:true},
  isolated: {isolated:true},
  sandbox: {sandbox:true},
  'no-sandbox': {sandbox:false},
  'snapshot-boxes': {snapshot:{boxes:true}},
  'ignore-https-errors': {ignoreHTTPSErrors:true},
  'ignore-roots': {ignoreRoots:true},
  'shared-browser-context': {sharedBrowserContext:true},
  'block-service-workers': {browser:{contextOptions:{serviceWorkers:'block'}}},
  'no-webmcp': {webmcp:false},
  vision: {capabilities:['vision']},
};
// What a false boolean environment variable means. Others change nothing.
const OFF = {headless:{headed:true}, headed:{headed:false}, sandbox:{sandbox:false}, isolated:{isolated:false}};

function readArgs(args, place) {
  const settings = [], lists = {};
  let config;
  for (let i = 0; i < args.length; i++) {
    const [, name, , inline] = /^--([a-z-]+)(=([\s\S]*))?$/.exec(args[i]) ?? unsupported(args[i]);
    // --save-video has an optional size.
    if (name === 'save-video' && (inline !== undefined || /^\d+[x,]\d+$/.test(args[i + 1] ?? ''))) {
      settings.push({saveVideo:dimensions(inline ?? args[++i])});
      continue;
    }
    if (Object.hasOwn(SWITCHES, name) && inline === undefined) { settings.push(SWITCHES[name]); continue; }
    const list = Object.hasOwn(LIST_FLAGS, name);
    if (name !== 'config' && !list && !Object.hasOwn(FLAGS, name)) unsupported('--' + name);
    const value = inline ?? args[++i];
    if (!value || inline === undefined && value.startsWith('--')) invalid('--' + name);
    if (name === 'config') config = value;
    else if (list) {
      (lists[name] ??= []).push(value);
      while (inline === undefined && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) lists[name].push(args[++i]);
    } else settings.push(FLAGS[name](value, place));
  }
  for (const [name, values] of Object.entries(lists)) settings.push(LIST_FLAGS[name](values));
  return {settings, config};
}

// Variables of the client process. None is forwarded to the driver.
const LANGUAGES = {javascript:'typescript', typescript:'typescript', python:'python', java:'java', csharp:'csharp'};
const DEBUG_ENV = ['DEBUG', 'DEBUG_COLORS', 'DEBUG_HIDE_DATE'];
const IGNORED_ENV = ['HOME', 'USERPROFILE', 'PLAYWRIGHT_BROWSERS_PATH', 'PW_TMPDIR_FOR_TEST', 'PWMCP_PROFILES_DIR_FOR_TEST',
  'PLAYWRIGHT_MCP_PING_TIMEOUT_MS'];

function readEnv(env, place) {
  const settings = [], ignored = [];
  let config, debug, language;
  for (const [key, value] of Object.entries(env)) {
    // An empty value means unset.
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string') invalid(key);
    if (DEBUG_ENV.includes(key)) { if (key === 'DEBUG') debug = value; continue; }
    if (key === 'PW_LANG_NAME') {
      language = Object.hasOwn(LANGUAGES, value) ? LANGUAGES[value] : invalid(key);
      continue;
    }
    if (IGNORED_ENV.includes(key)) { ignored.push('env.' + key); continue; }
    const name = /^PLAYWRIGHT_MCP_([A-Z_]+)$/.exec(key)?.[1].toLowerCase().replaceAll('_', '-');
    const rejected = () => { throw Error('Unsupported MCP environment variable: ' + key); };
    if (!name) rejected();
    if (name === 'config') config = value;
    else if (name === 'secrets-file') settings.push(FLAGS.secrets(value, place));
    else if (Object.hasOwn(FLAGS, name)) settings.push(FLAGS[name](value, place));
    else if (Object.hasOwn(LIST_FLAGS, name)) settings.push(LIST_FLAGS[name]([value]));
    else if (Object.hasOwn(SWITCHES, name)) {
      if (['1', 'true'].includes(value)) settings.push(SWITCHES[name]);
      else if (['0', 'false'].includes(value)) settings.push(OFF[name] ?? {});
      else invalid(key);
    } else rejected();
  }
  return {settings, config, debug, language, ignored};
}

const CLIENT_OPTIONS = ['args', 'clientName', 'config', 'cwd', 'env', 'noTimeoutForTest', 'omitArgs', 'roots',
  'rootsResponseDelay'];

// The client's working directory and workspace roots, for the harness to apply.
export function resolveClientOptions(options, {cwd}) {
  for (const key of Object.keys(options))
    if (!CLIENT_OPTIONS.includes(key)) throw Error('Unsupported MCP client option: ' + key);
  const root = realpathSync(cwd);
  const place = {base:root, root, cwd:resolve(cwd)};
  const result = {};
  if (options.cwd !== undefined) {
    const dir = directory(options.cwd, place, 'cwd');
    if (!lstatSync(dir, {throwIfNoEntry:false})?.isDirectory()) invalid('cwd');
    result.cwd = dir;
  }
  if (options.roots !== undefined) {
    if (!Array.isArray(options.roots)) invalid('roots');
    result.roots = options.roots.map(item => {
      const fields = Object.fromEntries(record(item, 'roots'));
      for (const [key, value] of Object.entries(fields))
        if (!['name', 'uri'].includes(key) || typeof value !== 'string') invalid('roots');
      return fields;
    });
  }
  if (options.rootsResponseDelay !== undefined) result.rootsResponseDelay = count(options.rootsResponseDelay, 'rootsResponseDelay');
  if (options.omitArgs !== undefined) result.omitArgs = texts(options.omitArgs, 'omitArgs');
  return result;
}

// Precedence matches the pinned server: config file, environment, command line.
export function resolveConfig(options, {origin, cwd, browser, args = [], caps = [], endpoints}) {
  const {omitArgs = [], ...client} = resolveClientOptions(options, {cwd});
  const root = realpathSync(cwd);
  const place = {base:client.cwd ?? root, root, cwd:resolve(cwd), origin};
  const cli = readArgs([...args, ...(options.args ?? [])].filter(arg => !omitArgs.includes(arg)), place);
  const env = readEnv(options.env ?? {}, place);
  const out = {'timeouts.action':5000};

  if (options.config !== undefined && cli.config !== undefined) throw Error('Pass MCP config once');
  const path = cli.config ?? (options.config === undefined ? env.config : undefined);
  if (path !== undefined) {
    const {file, data} = readLocal(path, place, '--config');
    read(parseConfig(data, '--config', file), SCHEMA, {...place, base:dirname(file)}, out);
  } else if (options.config !== undefined) {
    read(typeof options.config === 'string' ? parseConfig(options.config, 'config') : options.config, SCHEMA, place, out);
  }

  if (env.language) out.codegen ??= env.language;
  // Capabilities of a later layer replace the file's.
  const layer = (settings, enabled) => {
    for (const {capabilities:added, ...rest} of settings) {
      if (added) enabled.push(...capabilities(added, '--caps'));
      read(rest, SCHEMA, place, out);
    }
    return enabled;
  };
  const fromEnv = layer(env.settings, []);
  if (fromEnv.length) out.capabilities = fromEnv;

  if (browser) out['browser.browserName'] = browser;
  if (!options.noTimeoutForTest) out['timeouts.action'] = 10000;
  const enabled = layer(cli.settings, [...capabilities(caps, 'mcpCaps')]);
  const replaced = caps.length > 0 || cli.settings.some(setting => setting.capabilities);
  const active = replaced ? enabled : out.capabilities ?? [];

  const config = {origin, timeout:out['timeouts.action']};
  if (out['browser.remoteEndpoint'] !== undefined) {
    if (!endpoints?.has(out['browser.remoteEndpoint'])) unsupported('browser.remoteEndpoint');
    config.remoteEndpoint = out['browser.remoteEndpoint'];
  }
  if (out.allowUnrestrictedFileAccess) config.allowUnrestrictedFileAccess = true;
  if (out.saveSession) config.saveSession = true;
  if (out['timeouts.navigation']) config.navigationTimeout = out['timeouts.navigation'];
  if (out['snapshot.boxes'] !== undefined) config.boxes = out['snapshot.boxes'];
  if (out['snapshot.mode']) config.snapshot = out['snapshot.mode'];
  if (out.testIdAttribute) config.testId = out.testIdAttribute;
  for (const cap of CAPS) config[cap] = active.includes(cap);
  const unenforced = [...env.ignored];
  if (out['browser.contextOptions.recordVideo.dir']) {
    config.isolated = Boolean(out['browser.isolated'] ?? out.isolated);
    config.recordVideo = {dir:out['browser.contextOptions.recordVideo.dir'], size:out['browser.contextOptions.recordVideo.size']};
    unenforced.push('recordVideo');
  }
  for (const [cap, served] of Object.entries(EXTRA)) {
    if (!active.includes(cap)) continue;
    config[cap] = true;
    if (!served) unenforced.push('capabilities.' + cap);
  }
  for (const [field, sources, unremarkable] of RECORDED) {
    const value = sources.map(source => out[source]).find(item => item !== undefined);
    if (value === undefined || value === unremarkable) continue;
    config[field] = value;
    if (!ENFORCED.includes(field)) unenforced.push(field);
  }

  const pick = keys => Object.fromEntries(Object.keys(keys)
    .map(key => [key, out['browser.contextOptions.' + key]]).filter(([, value]) => value !== undefined));
  const contextOptions = pick(context), preferences = pick(media), state = out['browser.contextOptions.storageState'];
  const engine = out['browser.browserName'] ?? 'chromium';
  if (out.device && out.mobile) throw Error('Choose either --device or --mobile');
  const device = out.device ?? (out.mobile ? (engine === 'webkit' ? 'iPhone 17' : 'Pixel 10') : undefined);
  if (device) {
    if (!Object.hasOwn(devices, device)) invalid('device');
    for (const key of Object.keys(context))
      if (devices[device][key] !== undefined && contextOptions[key] === undefined)
        contextOptions[key] = devices[device][key];
  }
  if (engine === 'firefox' && contextOptions.isMobile) unsupported('browser.contextOptions.isMobile in Firefox');
  if (Object.keys(preferences).length) {
    config.media = preferences;
    contextOptions.mediaOptions = JSON.stringify(preferences);
  }
  if (out.headed === undefined && out['browser.launchOptions.headless'] === false) {
    config.headed = true;
    unenforced.push('headed');
  }
  if (out['browser.contextOptions.bypassCSP']) unenforced.push('bypassCSP');
  const proxied = proxySettings(out);
  if (proxied) contextOptions.proxy = proxied;
  else if (out['proxy.bypass'] !== undefined) unenforced.push('proxy.bypass');
  // noDefaults leaves downloads as they are in the driver's initial context.
  if (Object.keys(contextOptions).length || state) config.context = {...contextOptions, noDefaults:true};
  if (state) config.storageState = {...state, clear:false};
  if (active.includes('config')) {
    const resolved = {
      browser: {browserName: engine, isolated: Boolean(out['browser.isolated'] ?? out.isolated), launchOptions: {headless: out['browser.launchOptions.headless'] ?? !out.headed}, contextOptions: {...contextOptions}},
      console: {level: out['console.level'] ?? 'info'},
      timeouts: {action: out['timeouts.action'] ?? 5000, navigation: out['timeouts.navigation'] ?? 60000, ...(out['timeouts.idle'] !== undefined || out.idleTimeout !== undefined ? {idle: out.idleTimeout ?? out['timeouts.idle']} : {})},
      server: {},
      network: {},
      capabilities: [...active],
    };
    for (const [k, v] of Object.entries(out)) {
      if (v === undefined) continue;
      const parts = k.split('.');
      let cur = resolved;
      for (let i = 0; i < parts.length - 1; i++) {
        cur[parts[i]] ??= {};
        if (typeof cur[parts[i]] !== 'object' || cur[parts[i]] === null) cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = v;
    }
    // Report the requested setting. It never becomes a driver switch.
    if (out.sandbox !== undefined) resolved.browser.launchOptions.chromiumSandbox = out.sandbox;
    config.resolvedConfig = resolved;
  }
  // An isolated context never uses a profile on disk.
  if ((out['browser.isolated'] ?? out.isolated) === true) delete config.userDataDir;
  // Launch settings are enforced for Chromium as far as the driver accepts them.
  // A browser reached over CDP was started by its owner.
  if (engine === 'chromium' && !config.cdpEndpoint) {
    const applied = name => unenforced.includes(name) && unenforced.splice(unenforced.indexOf(name), 1);
    applied('ignoreDefaultArgs');
    if (config.launchArgs && forwardableArgs(config.launchArgs).length === config.launchArgs.length) applied('launchArgs');
  }
  if (config.cdpEndpoint) {
    if (engine !== 'chromium') unsupported('cdpEndpoint in ' + engine);
    if (device) throw Error('Device emulation is not supported with cdpEndpoint.');
  }
  if (unenforced.length) config.unenforced = unenforced;
  if (out['console.level']) config.consoleLevel = out['console.level'];
  if (out.outputDir) config.outputDir = out.outputDir;
  const isolated = out.isolated ?? out['browser.isolated'];
  return {browser:engine, config, ...(isolated !== undefined && {isolated}), ...(out.outputDir && {outputDir:out.outputDir}), ...client,
    ...(env.debug !== undefined && {debug:env.debug})};
}

// `node reference-mcp-config.mjs ARGS` only checks command line settings, for
// cases which expect the server to refuse them. It serves nothing.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { resolveConfig({args:process.argv.slice(2)}, {origin:'http://localhost', cwd:process.cwd()}); }
  catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
