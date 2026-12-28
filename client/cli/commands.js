// Command names and output conventions follow Playwright CLI. This table is the
// only source for argument validation and help. Unsupported commands stay out of
// the help and fail explicitly.
const TARGET = 'Element reference from the page snapshot, a unique CSS selector or a locator';
const KEY = 'Name of the key or character, such as ArrowLeft or a';
const INDEX = '1-based number of the request as listed by requests';
const commands = new Map();

function parseType(type) {
  const optional = type.endsWith('?');
  const base = optional ? type.slice(0, -1) : type;
  return {optional, type:base.startsWith('one:') ? 'enum' : base, values:base.startsWith('one:') ? base.slice(4).split('|') : undefined};
}
function describe(shape) {
  return Object.entries(shape).map(([name, [type, description]]) => ({name, description, ...parseType(type)}));
}
// `raw` commands print only their value.
function add(category, name, description, args = {}, options = {}, flags = {}) {
  commands.set(name, {name, category, description, args:describe(args), options:describe(options), ...flags});
}

add('core', 'open', 'Open the browser', {url:['string?', 'The URL to navigate to']}, {
  browser:['string?', 'Browser to use, possible values: chromium, chrome, firefox, webkit, blood'],
  mobile:['boolean?', 'Emulate a mobile device'],
  device:['string?', 'Emulate a named device such as iPhone 15'],
  config:['string?', 'Path to the configuration file, defaults to .playwright/cli.config.json'],
  headed:['boolean?', 'Run browser in headed mode (not supported yet)'],
  'idle-timeout':['number?', 'Close the session after this many milliseconds without a command. Defaults to one hour. Pass 0 to disable'],
  persistent:['boolean?', 'Reuse a temporary Chromium profile for this session'],
  profile:['string?', 'Path to a Chromium profile in the system temporary directory'],
});
add('core', 'close', 'Close the browser', {}, {all:['boolean?', 'Close all browser sessions in this workspace']});
add('core', 'goto', 'Navigate to a URL', {url:['string', 'The URL to navigate to']});
add('core', 'type', 'Type text into the focused element', {text:['string', 'Text to type']}, {submit:['boolean?', 'Press Enter after typing']});
for (const [name, text] of [['click','Perform click on a web page'],['dblclick','Perform double click on a web page']])
  add('core', name, text, {target:['string', TARGET], button:['one:left|right|middle?', 'Button to click, defaults to left']},
    {modifiers:['strings?', 'Modifier key to press (repeatable)']});
add('core', 'fill', 'Fill text into editable element', {target:['string', TARGET], text:['string', 'Text to fill']}, {submit:['boolean?', 'Press Enter after filling']});
add('core', 'drag', 'Perform drag and drop between two elements', {startTarget:['string', TARGET], endTarget:['string', TARGET]});
add('core', 'drop', 'Drop files or data onto an element', {target:['string', TARGET]}, {
  path:['strings?', 'Path to a file to drop onto the element (repeatable)'],
  data:['strings?', 'Data to drop in "mime/type=value" format (repeatable)'],
});
add('core', 'hover', 'Hover over element on page', {target:['string', TARGET]});
add('core', 'select', 'Select an option in a dropdown', {target:['string', TARGET], val:['string', 'Value or label to select']});
add('core', 'upload', 'Upload one or multiple files', {files:['strings', 'Paths to the files to upload']});
add('core', 'check', 'Check a checkbox or radio button', {target:['string', TARGET]});
add('core', 'uncheck', 'Uncheck a checkbox or radio button', {target:['string', TARGET]});
add('core', 'snapshot', 'Capture page snapshot to obtain element refs', {target:['string?', TARGET]}, {
  filename:['string?', 'Save the snapshot to a file instead of printing it'],
  depth:['number?', 'Limit snapshot depth, unlimited by default'],
  boxes:['boolean?', 'Include bounding boxes as [box=x,y,width,height]'],
});
add('core', 'find', 'Search the page snapshot for text or a regular expression', {text:['string?', 'Plain text to search for, ignoring case']}, {
  regex:['string?', 'Regular expression to search for, for example /error/i'],
  filename:['string?', 'Save results to a file instead of printing them'],
  'max-results':['number?', 'Maximum number of matches to return'],
});
add('core', 'eval', 'Evaluate JavaScript expression on page or element', {func:['string', 'Expression, () => value or element => value'], target:['string?', TARGET]}, {
  filename:['string?', 'Save the result to a file instead of printing it'],
  format:['one:json|string|default?', 'Result format'],
});
add('core', 'dialog-accept', 'Accept a dialog', {prompt:['string?', 'Text for a prompt dialog']});
add('core', 'dialog-dismiss', 'Dismiss a dialog');
add('core', 'resize', 'Resize the browser viewport', {w:['number', 'Viewport width'], h:['number', 'Viewport height']});
add('core', 'delete-data', 'Delete session data');

add('navigation', 'go-back', 'Go back to the previous page');
add('navigation', 'go-forward', 'Go forward to the next page');
add('navigation', 'reload', 'Reload the current page');

add('keyboard', 'press', 'Press a key on the keyboard', {key:['string', KEY]});
add('keyboard', 'keydown', 'Press a key down on the keyboard', {key:['string', KEY]});
add('keyboard', 'keyup', 'Release a key on the keyboard', {key:['string', KEY]});

add('mouse', 'mousemove', 'Move mouse to a given position', {x:['number', 'X coordinate'], y:['number', 'Y coordinate']});
add('mouse', 'mousedown', 'Press mouse down', {button:['one:left|right|middle?', 'Button to press, defaults to left']});
add('mouse', 'mouseup', 'Release the mouse button', {button:['one:left|right|middle?', 'Button to release, defaults to left']});
add('mouse', 'mousewheel', 'Scroll mouse wheel', {dx:['number', 'X delta'], dy:['number', 'Y delta']});

add('export', 'screenshot', 'Take a screenshot of the current page or element', {target:['string?', TARGET]}, {
  filename:['string?', 'File name to save the screenshot to'],
  type:['one:png|jpeg|webp?', 'Image format, inferred from the filename or png'],
  'full-page':['boolean?', 'Capture the full scrollable page'],
  hires:['boolean?', 'Capture device pixels instead of CSS pixels'],
  'omit-background':['boolean?', 'Hide the default white background'],
});
add('export', 'pdf', 'Save page as PDF', {}, {filename:['string?', 'File name to save the PDF to']});

add('tabs', 'tab-list', 'List all tabs');
add('tabs', 'tab-new', 'Create a new tab', {url:['string?', 'The URL to open']}, {'isolated-context':['string?', 'Name of an isolated context. Its tabs share cookies and storage']});
add('tabs', 'tab-close', 'Close a browser tab', {index:['number?', 'Tab index, defaults to the current tab']});
add('tabs', 'tab-select', 'Select a browser tab', {index:['number', 'Tab index']});

add('storage', 'state-load', 'Load browser storage state from a file', {filename:['string', 'File to load']});
add('storage', 'state-save', 'Save browser storage state to a file', {filename:['string?', 'File to write']});
add('storage', 'cookie-list', 'List cookies', {}, {domain:['string?', 'Filter by domain'], path:['string?', 'Filter by path']}, {raw:true});
add('storage', 'cookie-get', 'Get a cookie by name', {name:['string', 'Cookie name']}, {}, {raw:true});
add('storage', 'cookie-set', 'Set a cookie', {name:['string', 'Cookie name'], value:['string', 'Cookie value']}, {
  domain:['string?', 'Cookie domain'], path:['string?', 'Cookie path'], expires:['number?', 'Expiration as Unix timestamp'],
  httpOnly:['boolean?', 'HTTP only cookie'], secure:['boolean?', 'Secure cookie'], sameSite:['one:Strict|Lax|None?', 'SameSite attribute'],
});
add('storage', 'cookie-delete', 'Delete a cookie', {name:['string', 'Cookie name']}, {domain:['string?', 'Only on this domain'], path:['string?', 'Only on this path']});
add('storage', 'cookie-clear', 'Clear all cookies');
for (const kind of ['localStorage', 'sessionStorage']) {
  const prefix = kind.toLowerCase();
  add('storage', prefix + '-list', `List all ${kind} items`, {}, {}, {raw:true});
  add('storage', prefix + '-get', `Get a ${kind} item`, {key:['string', 'Item key']}, {}, {raw:true});
  add('storage', prefix + '-set', `Set a ${kind} item`, {key:['string', 'Item key'], value:['string', 'Item value']});
  add('storage', prefix + '-delete', `Delete a ${kind} item`, {key:['string', 'Item key']});
  add('storage', prefix + '-clear', `Clear all ${kind} items`);
}

// Command suffix, option of page.emulateMedia and accepted values.
export const media = {
  'color-scheme':['colorScheme', 'light|dark'], 'reduced-motion':['reducedMotion', 'reduce|no-preference'],
  'forced-colors':['forcedColors', 'active|none'], contrast:['contrast', 'more|no-preference'], media:['media', 'screen|print'],
};
for (const [name, [, values]] of Object.entries(media)) {
  add('emulation', 'set-' + name, `Emulate the ${name.replace('-', ' ')} feature`, {value:['one:' + values, 'Value to emulate']});
  add('emulation', 'clear-' + name, `Clear ${name.replace('-', ' ')} emulation`);
}

add('network', 'requests', 'List network requests since loading the page', {}, {
  static:['boolean?', 'Include successful static resources'], filter:['string?', 'Only list URLs matching this regular expression'],
  all:['boolean?', 'Include requests from before the last navigation'], clear:['boolean?', 'Clear the list'],
});
add('network', 'request', 'Show details of a network request', {index:['number', INDEX]}, {filename:['string?', 'File to write']});
for (const part of ['request-headers', 'request-body', 'response-headers', 'response-body'])
  add('network', part, `Print the ${part.replace('-', ' ')} of a network request`, {index:['number', INDEX]}, {filename:['string?', 'File to write']}, {raw:true});
add('network', 'route', 'Mock, abort or modify requests matching a URL pattern', {pattern:['string', 'URL pattern, for example **/api/users']}, {
  'resource-type':['string?', 'Only handle this resource type, for example fetch or image'],
  abort:['flag?', 'Abort requests, optionally with an error code such as timedout'],
  status:['number?', 'HTTP status code, defaults to 200'], body:['string?', 'Response body'],
  'body-file':['string?', 'File with the response body'], 'content-type':['string?', 'Content-Type header'],
  header:['strings?', 'Header in "Name: Value" format (repeatable)'], 'remove-header':['string?', 'Comma-separated request headers to remove'],
  'allow-origin':['string?', 'Access-Control-Allow-Origin response header'], upstream:['string?', 'Fetch the response from this URL'],
});
add('network', 'route-list', 'List active network routes', {}, {}, {raw:true});
add('network', 'unroute', 'Remove routes matching a pattern, or all routes', {pattern:['string?', 'URL pattern to remove']});
add('network', 'network-state-set', 'Set the browser network state', {state:['one:online|offline', 'Network state']});

add('devtools', 'console', 'List console messages', {'min-level':['one:error|warning|info|debug?', 'Least severe level to print, defaults to info']}, {
  all:['boolean?', 'Include messages from before the last navigation'], clear:['boolean?', 'Clear the list'],
});
add('devtools', 'recording-start', 'Start recording actions as Playwright code');
add('devtools', 'recording-stop', 'Stop recording actions and print the recorded Playwright code');
add('devtools', 'tracing-start', 'Start trace recording');
add('devtools', 'tracing-stop', 'Stop trace recording and save the trace');
add('devtools', 'video-start', 'Start video recording', {filename:['string?', 'Path to save the video file']}, {
  size:['string?', 'Video size as WxH, for example 800x600'],
  fps:['number?', 'Frames per second'],
  cursor:['boolean?', 'Show an animated mouse cursor for pointer actions'],
});
add('devtools', 'video-stop', 'Stop video recording and save the video');
add('devtools', 'video-chapter', 'Show a chapter title card in the video', {title:['string', 'Chapter title']}, {
  description:['string?', 'Chapter description'],
  duration:['number?', 'Duration in milliseconds'],
});
add('devtools', 'video-show-actions', 'Show action annotations during video recording', {}, {
  duration:['number?', 'Annotation duration in milliseconds'],
  position:['one:top-left|top|top-right|bottom-left|bottom|bottom-right?', 'Position of the action title'],
  'font-size':['number?', 'Font size in pixels'],
  cursor:['one:none|pointer?', 'Cursor style'],
});
add('devtools', 'video-hide-actions', 'Hide action annotations during video recording');
add('devtools', 'run-code', 'Run trusted Playwright code in the session process', {code:['string?', 'Function that receives page']}, {filename:['string?', 'Load code from this file']});
add('devtools', 'highlight', 'Highlight matching elements', {target:['string?', TARGET]}, {
  hide:['boolean?', 'Remove highlights'], style:['string?', 'CSS declarations for the highlight'],
});
add('devtools', 'generate-locator', 'Generate a locator for the given element', {target:['string', TARGET]});
add('install', 'install', 'Initialize workspace', {}, {
  skills:['flag?', 'Install agent skills (claude or agents)'], global:['boolean?', 'Install skills into the home directory (alias: -g)'],
});
add('install', 'install-browser', 'Inspect or dry-run browser installations', {browser:['string?', 'Browser name']}, {
  list:['boolean?', 'List available browser builds'],
  'dry-run':['boolean?', 'Show what would be installed without downloading'],
  shell:['boolean?', 'Include headless shell build (use --no-shell to exclude)'],
});
add('devtools', 'webmcp-list', 'List WebMCP tools registered on the current page');
add('devtools', 'webmcp-call', 'Call a WebMCP tool registered on the page', {name:['string', 'WebMCP tool name']}, {
  params:['string?', 'JSON object with tool parameters'],
  frame:['string?', 'Frame URL or selector to disambiguate'],
});
add('config', 'config-print', 'Print the resolved configuration', {}, {}, {hidden:true});
add('browsers', 'attach', 'Attach to a browser server by name, or to a running Chromium browser over CDP', {name:['string?', 'Title of a browser server from browser.bind()']}, {
  cdp:['string?', 'Loopback CDP URL or browser channel, for example chrome or chrome-dev'],
  endpoint:['string?', 'Browser server endpoint (not supported yet)'],
  extension:['flag?', 'Connect through the local test extension (reference fixtures only)'],
  'session-color':['string?', 'Color for the extension tab group'],
  'tab-group':['boolean?', 'Group the approved tabs'],
  config:['string?', 'Path to the configuration file, defaults to .playwright/cli.config.json'],
  'idle-timeout':['number?', 'Close the session after this many milliseconds without a command. Defaults to one hour. Pass 0 to disable'],
});
add('browsers', 'detach', 'Disconnect an attached session and leave its browser running', {}, {
  'close-tabs':['boolean?', 'Close the extension session tabs on detach'],
});
add('browsers', 'show', 'Start the local dashboard', {}, {
  port:['number?', 'Port on 127.0.0.1, defaults to a free port'],
  annotate:['boolean?', 'Wait for screenshot feedback in the dashboard'],
  kill:['boolean?', 'Stop the dashboard'],
});
add('browsers', 'list', 'List browser sessions', {}, {all:['boolean?', 'Include all workspaces']});
add('browsers', 'close-all', 'Close all browser sessions in this workspace');
add('browsers', 'kill-all', 'Close all registered sessions');

export {commands};
export const unsupported = new Set(['tray', 'pause-at', 'resume', 'step-over']);

const globals = new Set(['json', 'raw', 'session', 'help', 'version']);
const booleans = new Set(['json', 'raw', 'help', 'version']);
for (const command of commands.values())
  for (const option of command.options) if (option.type === 'boolean') booleans.add(option.name);
const short = {s:'session', g:'global', h:'help', v:'version'};

export class UsageError extends Error { name = 'UsageError'; }

// Values never become booleans or numbers here, so text such as 08123 survives.
export function parseArgv(argv) {
  const positional = [], options = Object.create(null);
  const set = (key, value) => {
    options[key] = options[key] === undefined || typeof value === 'boolean' || typeof options[key] === 'boolean'
      ? value : [].concat(options[key], value);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { positional.push(...argv.slice(i + 1)); break; }
    const match = /^(?:--([^=]+)|-([A-Za-z]))(?:=([\s\S]*))?$/.exec(arg);
    // Only letters introduce a short option. -100 and -.5 are values.
    if (!match) {
      if (/^-[A-Za-z]/.test(arg)) throw new UsageError('Unknown option: ' + arg);
      positional.push(arg);
      continue;
    }
    let [, key, letter, value] = match;
    if (letter) key = Object.hasOwn(short, letter) ? short[letter] : letter;
    if (value !== undefined) {
      if (booleans.has(key)) throw new UsageError(`boolean option '--${key}' should not be passed with '=value', use '--${key}' or '--no-${key}' instead`);
      set(key, value);
    } else if (!letter && key.startsWith('no-')) set(key.slice(3), false);
    else if (booleans.has(key) || i + 1 === argv.length || /^--?[A-Za-z]/.test(argv[i + 1])) set(key, true);
    else set(key, argv[++i]);
  }
  return {positional, options};
}

function convert(spec, value, label) {
  const {type, optional, values} = spec;
  if (value === undefined) {
    if (optional) return undefined;
    throw new UsageError(`error: ${label}: expected ${type === 'number' ? "number, received 'undefined'" : 'string, received undefined'}`);
  }
  if (type === 'flag') return value;
  if (type === 'boolean') {
    if (typeof value !== 'boolean') throw new UsageError(`error: ${label}: expected boolean, received '${value}'`);
    return value;
  }
  if (type === 'strings') {
    const list = [].concat(value);
    if (list.some(item => typeof item !== 'string')) throw new UsageError(`error: ${label}: expected string, received boolean`);
    return list;
  }
  if (typeof value !== 'string') throw new UsageError(`error: ${label}: expected ${type === 'number' ? 'number' : 'string'}, received ${Array.isArray(value) ? 'array' : typeof value}`);
  if (type === 'number') {
    const number = value.trim() ? Number(value) : NaN;
    if (!Number.isFinite(number)) throw new UsageError(`error: ${label}: expected number, received '${value}'`);
    return number;
  }
  if (type === 'enum' && !values.includes(value)) throw new UsageError(`error: ${label}: expected one of ${values.join('|')}, received '${value}'`);
  return value;
}

export function unknownOptions(command, options) {
  return Object.keys(options).filter(key => !globals.has(key) && !command.options.some(option => option.name === key));
}
export const isVariadic = command => command.args.at(-1)?.type === 'strings';

export function bindArguments(command, positional, options) {
  const params = {};
  command.args.forEach((spec, index) => {
    const rest = spec.type === 'strings' ? positional.slice(index) : undefined;
    params[spec.name] = convert(spec, rest ? (rest.length ? rest : undefined) : positional[index], `'${spec.name}' argument`);
  });
  for (const spec of command.options) params[spec.name] = convert(spec, options[spec.name], `'--${spec.name}' option`);
  return params;
}

const pad = (prefix, text, width = 32) => prefix + ' '.repeat(Math.max(1, width - prefix.length)) + text;
const argText = arg => {
  const name = arg.name + (arg.type === 'strings' ? '...' : '');
  return arg.optional ? `[${name}]` : `<${name}>`;
};
const signature = command => [command.name, ...command.args.map(argText)].join(' ');
const detail = spec => spec.description + (spec.values ? ` (one of: ${spec.values.join(', ')})` : '');
const headings = {core:'Core', navigation:'Navigation', keyboard:'Keyboard', mouse:'Mouse', export:'Save as', tabs:'Tabs', storage:'Storage',
  emulation:'Emulation', network:'Network', devtools:'DevTools', install:'Install', config:'Configuration', browsers:'Browser sessions'};

export function commandHelp(command) {
  const lines = ['playwright-cli ' + signature(command), '', command.description, ''];
  if (command.args.length) lines.push('Arguments:', ...command.args.map(arg => pad('  ' + argText(arg), detail(arg))));
  if (command.options.length) lines.push('Options:', ...command.options.map(option => pad('  --' + option.name, detail(option))));
  return lines.join('\n').trimEnd();
}
export function globalHelp() {
  const lines = ['Usage: playwright-cli <command> [args] [options]', 'Usage: playwright-cli -s=<session> <command> [args] [options]'];
  for (const [category, heading] of Object.entries(headings)) {
    const listed = [...commands.values()].filter(command => command.category === category && !command.hidden);
    if (listed.length) lines.push('', heading + ':', ...listed.map(command => pad('  ' + signature(command), command.description)));
  }
  lines.push('', 'Global options:', pad('  --help [command]', 'Print help'), pad('  --json', 'Print the response as JSON'),
    pad('  --raw', 'Print only the result value'), pad('  --version', 'Print version'));
  return lines.join('\n');
}
