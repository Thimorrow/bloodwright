// INI form of an MCP config file: dotted keys, optional [section] prefixes.
// Values are typed by key, like the pinned server. Unknown keys stay strings,
// so the config schema can reject them by name.
const invalid = line => { throw Error('Invalid INI line in MCP setting: config, line ' + line); };

const BOOLEANS = ['saveSession', 'saveTrace', 'sharedBrowserContext', 'webmcp', 'sandbox', 'headed', 'mobile',
  'ignoreRoots', 'ignoreHTTPSErrors', 'isolated', 'snapshot.boxes', 'browser.isolated',
  'browser.launchOptions.headless', 'browser.launchOptions.chromiumSandbox',
  ...['bypassCSP', 'hasTouch', 'isMobile', 'javaScriptEnabled', 'ignoreHTTPSErrors', 'acceptDownloads', 'offline']
    .map(key => 'browser.contextOptions.' + key)];
const NUMBERS = ['idleTimeout', 'outputMaxSize', 'server.port', 'port',
  ...['action', 'navigation', 'expect', 'settle', 'idle'].map(key => 'timeouts.' + key),
  'browser.contextOptions.deviceScaleFactor',
  ...['viewport', 'screen'].flatMap(key => ['width', 'height'].map(side => `browser.contextOptions.${key}.${side}`))];
const SIZES = ['saveVideo', 'browser.contextOptions.viewport', 'browser.contextOptions.screen'];
// Comma-separated lists. Origins may also use semicolons.
const LISTS = ['capabilities', 'redactUrlParams', 'grantPermissions', 'server.allowedHosts',
  'browser.contextOptions.permissions'];
const ORIGINS = ['network.allowedOrigins', 'network.blockedOrigins'];
// One entry per line, because a browser argument may itself contain commas.
const LINES = ['initScript', 'initPage', 'browser.initScript', 'browser.initPage',
  'browser.launchOptions.args', 'browser.launchOptions.ignoreDefaultArgs'];

export function isIni(data, file = '') {
  if (/\.ini$/i.test(file)) return true;
  const text = data.replace(/^\uFEFF/, '');
  return !/^\s*\{/.test(text) && /^[ \t]*(\[[A-Za-z][\w.-]*\][ \t]*\r?$|[A-Za-z_][\w.-]*(\[\])?[ \t]*=)/m.test(text);
}

function unquote(raw, line) {
  if (raw.startsWith('"')) {
    try { return {quoted:true, value:JSON.parse(raw)}; } catch { invalid(line); }
  }
  if (raw.length > 1 && raw.startsWith("'") && raw.endsWith("'")) return {quoted:true, value:raw.slice(1, -1)};
  return {quoted:false, value:raw.replace(/\s+[;#].*$/, '')};
}

function typed(key, {quoted, value}) {
  const split = pattern => quoted ? [value] : value.split(pattern).map(item => item.trim()).filter(Boolean);
  const json = () => {
    if (quoted || !value.startsWith('[')) return;
    try { const list = JSON.parse(value); return Array.isArray(list) ? list : undefined; } catch {}
  };
  if (BOOLEANS.includes(key)) return value === 'true' || (value === 'false' ? false : value);
  if (NUMBERS.includes(key)) return value !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
  if (SIZES.includes(key)) {
    const match = /^(\d+)\s*[x,]\s*(\d+)$/.exec(value);
    if (match) return {width:Number(match[1]), height:Number(match[2])};
    return value === 'true' || (value === 'false' ? false : value);
  }
  if (LISTS.includes(key)) return json() ?? split(',');
  if (ORIGINS.includes(key)) return json() ?? split(/[;,]/);
  if (LINES.includes(key)) return json() ?? [value];
  return value;
}

export function parseIni(data) {
  const result = {};
  let section = '';
  const lines = data.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let number = 1; number <= lines.length; number++) {
    const line = lines[number - 1].trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;
    const header = /^\[([A-Za-z][\w.-]*)\]$/.exec(line);
    if (header) { section = header[1] + '.'; continue; }
    const match = /^([A-Za-z_][\w.-]*?)(\[\])?\s*=\s*(.*)$/.exec(line) ?? invalid(number);
    const key = section + match[1];
    const value = typed(key, unquote(match[3], number));
    const parts = key.split('.');
    // No prototype members: the names come from a file.
    if (parts.some(part => !part || part in Object.prototype)) invalid(number);
    let target = result;
    for (const part of parts.slice(0, -1)) {
      if (!Object.hasOwn(target, part)) target[part] = {};
      target = target[part];
      if (target === null || typeof target !== 'object' || Array.isArray(target)) invalid(number);
    }
    const last = parts.at(-1);
    if ((match[2] || LINES.includes(key)) && Array.isArray(target[last])) target[last].push(...[value].flat());
    else target[last] = match[2] ? [value].flat() : value;
  }
  return result;
}
