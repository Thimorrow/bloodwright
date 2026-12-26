// Allowlisted MCP configuration for the reference harness. A setting is either
// mapped to something Blood enforces or rejected by name, never passed through.
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { devices } from '../client/third_party/device-descriptors.js';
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
// Blood always launches headless, sandboxed and without a persistent profile.
const always = (value, name) => value === true ? undefined : unsupported(name + '=' + JSON.stringify(value));

const size = (value, name) => {
  const fields = Object.fromEntries(record(value, name));
  if (Object.keys(fields).sort().join() !== 'height,width') invalid(name);
  return {width:integer(8192)(fields.width, name), height:integer(8192)(fields.height, name)};
};

// Core tools are always on. The optional pdf capability requires Chromium.
const CORE = ['core', 'core-navigation', 'core-tabs', 'core-input'];
const CAPS = ['network', 'storage', 'testing', 'vision', 'pdf'];
const capabilities = (value, name) => {
  if (!Array.isArray(value)) invalid(name);
  for (const cap of value) if (![...CORE, ...CAPS].includes(cap)) unsupported(name + '=' + cap);
  return value.filter(cap => CAPS.includes(cap));
};

// Read a regular file inside the test's output directory, without symlinks.
function readLocal(path, {base, root, cwd}, name) {
  // macOS may spell the same output directory /var/... and /private/var/...
  const requested = resolve(base, text(path, name));
  const file = requested.startsWith(cwd + sep) ? root + requested.slice(cwd.length) : requested;
  const outside = () => { throw Error('MCP file is outside the test directory: ' + name); };
  if (!file.startsWith(root + sep)) outside();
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

const SCHEMA = {
  capabilities,
  saveSession: bool,
  outputDir: (value, name, {root, cwd}) => {
    const requested = resolve(root, text(value, name));
    if (![root, cwd].includes(dirname(requested))) invalid(name);
    const leaf = requested.slice(dirname(requested).length + 1);
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(leaf)) invalid(name);
    return leaf;
  },
  device: text,
  mobile: bool,
  testIdAttribute: text,
  snapshot: {mode:oneOf('full', 'none'), boxes:bool},
  timeouts: {action:integer(600000), navigation:integer(600000)},
  browser: {
    browserName: oneOf('chromium', 'firefox', 'webkit'),
    isolated: always,
    launchOptions: {headless:always, chromiumSandbox:always},
    contextOptions: {...context, ...media, storageState},
  },
};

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
// Each value flag is also accepted as PLAYWRIGHT_MCP_<NAME>, below the CLI.
const FLAGS = {
  'output-dir': value => ({outputDir:value}),
  device: value => ({device:value}),
  browser: value => ({browser:{browserName:value}}),
  caps: value => ({capabilities:value.split(',')}),
  'snapshot-mode': value => ({snapshot:{mode:value}}),
  'storage-state': value => ({browser:{contextOptions:{storageState:value}}}),
  'test-id-attribute': value => ({testIdAttribute:value}),
  'timeout-navigation': value => ({timeouts:{navigation:number(value)}}),
  'timeout-action': value => ({timeouts:{action:number(value)}}),
  'user-agent': value => ({browser:{contextOptions:{userAgent:value}}}),
  'viewport-size': value => ({browser:{contextOptions:{viewport:dimensions(value)}}}),
};
const SWITCHES = {
  'save-session': {saveSession:true},
  mobile: {mobile:true},
  headless: {browser:{launchOptions:{headless:true}}},
  isolated: {browser:{isolated:true}},
  'snapshot-boxes': {snapshot:{boxes:true}},
  vision: {capabilities:['vision']},
};

function readArgs(args) {
  const settings = [];
  let config;
  for (let i = 0; i < args.length; i++) {
    const [, name, , inline] = /^--([a-z-]+)(=([\s\S]*))?$/.exec(args[i]) ?? unsupported(args[i]);
    if (Object.hasOwn(SWITCHES, name) && inline === undefined) { settings.push(SWITCHES[name]); continue; }
    if (name !== 'config' && !Object.hasOwn(FLAGS, name)) unsupported('--' + name);
    const value = inline ?? args[++i];
    if (!value || inline === undefined && value.startsWith('--')) invalid('--' + name);
    if (name === 'config') config = value;
    else settings.push(FLAGS[name](value));
  }
  return {settings, config};
}

const CLIENT_OPTIONS = ['args', 'clientName', 'config', 'env', 'noTimeoutForTest'];

// Precedence matches the pinned server: config file, environment, command line.
export function resolveConfig(options, {origin, cwd, browser, args = [], caps = []}) {
  for (const key of Object.keys(options))
    if (!CLIENT_OPTIONS.includes(key)) throw Error('Unsupported MCP client option: ' + key);
  const root = realpathSync(cwd);
  const place = {base:root, root, cwd:resolve(cwd), origin};
  const cli = readArgs([...args, ...(options.args ?? [])]);
  const out = {'timeouts.action':5000};

  if (options.config !== undefined && cli.config !== undefined) throw Error('Pass MCP config once');
  if (cli.config !== undefined) {
    const {file, data} = readLocal(cli.config, place, '--config');
    read(parse(data, '--config'), SCHEMA, {...place, base:dirname(file)}, out);
  } else if (options.config !== undefined) {
    read(typeof options.config === 'string' ? parse(options.config, 'config') : options.config, SCHEMA, place, out);
  }

  // The environment is parsed here and never forwarded to the driver.
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) continue;
    const name = /^PLAYWRIGHT_MCP_([A-Z_]+)$/.exec(key)?.[1].toLowerCase().replaceAll('_', '-');
    if (!name || !Object.hasOwn(FLAGS, name)) throw Error('Unsupported MCP environment variable: ' + key);
    read(FLAGS[name](text(value, key)), SCHEMA, place, out);
  }

  if (browser) out['browser.browserName'] = browser;
  if (!options.noTimeoutForTest) out['timeouts.action'] = 10000;
  const enabled = [...capabilities(caps, 'mcpCaps')];
  let replaced = caps.length > 0;
  for (const layer of cli.settings) {
    const {capabilities:added, ...rest} = layer;
    if (added) { enabled.push(...capabilities(added, '--caps')); replaced = true; }
    read(rest, SCHEMA, place, out);
  }
  const active = replaced ? enabled : out.capabilities ?? [];

  const config = {origin, timeout:out['timeouts.action']};
  if (out.saveSession) config.saveSession = true;
  if (out['timeouts.navigation']) config.navigationTimeout = out['timeouts.navigation'];
  if (out['snapshot.boxes'] !== undefined) config.boxes = out['snapshot.boxes'];
  if (out['snapshot.mode']) config.snapshot = out['snapshot.mode'];
  if (out.testIdAttribute) config.testId = out.testIdAttribute;
  for (const cap of CAPS) config[cap] = active.includes(cap);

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
  // noDefaults leaves downloads as they are in the driver's initial context.
  if (Object.keys(contextOptions).length || state) config.context = {...contextOptions, noDefaults:true};
  if (state) config.storageState = {...state, clear:false};
  return {browser:engine, config, ...(out.outputDir && {outputDir:out.outputDir})};
}
