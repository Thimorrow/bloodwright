// Locators typed on the command line are data. Parse a small grammar shared by
// the JavaScript, Python, Java and C# spellings. Never evaluate the text.
const METHODS = new Map([
  'getByRole', 'getByText', 'getByLabel', 'getByPlaceholder', 'getByAltText', 'getByTitle', 'getByTestId',
  'locator', 'frameLocator', 'contentFrame', 'first', 'last', 'nth', 'filter',
].map(name => [name.toLowerCase(), name]));

class Reader {
  constructor(text) { this.text = text; this.at = 0; }
  take(pattern) {
    pattern.lastIndex = this.at;
    const match = pattern.exec(this.text);
    if (match) this.at = pattern.lastIndex;
    return match;
  }
  space() { this.take(/\s*/y); }
  has(token) {
    this.space();
    if (!this.text.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }
  need(token) { if (!this.has(token)) throw SyntaxError('Expected ' + token); }
  name() { this.space(); return this.take(/[A-Za-z_]\w*/y)?.[0]; }

  string() {
    this.space();
    const quote = this.take(/["'`]/y)?.[0];
    if (!quote) return undefined;
    let value = '';
    for (;;) {
      const char = this.text[this.at++];
      if (char === undefined) throw SyntaxError('Unterminated string');
      if (char === quote) return value;
      if (char !== '\\') { value += char; continue; }
      const escaped = this.text[this.at++];
      if (escaped === 'u') {
        const code = this.take(/[0-9a-fA-F]{4}/y);
        if (!code) throw SyntaxError('Invalid escape');
        value += String.fromCharCode(parseInt(code[0], 16));
      } else value += {n:'\n', r:'\r', t:'\t'}[escaped] ?? escaped ?? '';
    }
  }

  // Returns {value} or {options}. Enum members such as AriaRole.BUTTON are lowercased.
  argument() {
    const string = this.string();
    if (string !== undefined) return {value:string};
    const regex = this.take(/\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\[])+)\/([a-z]*)/y);
    if (regex) return {value:new RegExp(regex[1], regex[2])};
    const number = this.take(/-?\d+/y);
    if (number) return {value:Number(number[0])};
    if (this.has('{')) return {options:this.fields('}', ':')};
    const name = this.name();
    if (name === 'new') {
      if (this.has('(')) { this.need(')'); this.need('{'); return {options:this.fields('}', '=')}; }
      if (!this.take(/[\s\w.]+/y)) throw SyntaxError('Expected options');
      this.need('('); this.need(')');
      if (this.has('{')) return {options:this.fields('}', '=')};
      const options = {};
      while (this.has('.')) {
        const setter = this.name();
        if (!/^set[A-Z]/.test(setter ?? '')) throw SyntaxError('Expected a setter');
        this.need('(');
        options[camel(setter.slice(3))] = this.argument().value;
        this.need(')');
      }
      return {options};
    }
    if (/^(true|false)$/i.test(name ?? '')) return {value:name.toLowerCase() === 'true'};
    if (name === 'AriaRole' && this.has('.')) return {value:this.name()?.toLowerCase()};
    if (name && this.has('=')) return {options:{[camel(name)]:this.argument().value}};
    throw SyntaxError('Unexpected argument');
  }
  fields(end, separator) {
    const options = {};
    while (!this.has(end)) {
      const name = this.string() ?? this.name();
      if (!name) throw SyntaxError('Expected an option');
      this.need(separator);
      const {value} = this.argument();
      if (value === undefined) throw SyntaxError('Expected an option value');
      options[camel(name)] = value;
      if (!this.has(',')) { this.need(end); break; }
    }
    return options;
  }
}
const camel = name => (name[0].toLowerCase() + name.slice(1)).replace(/_(\w)/g, (_, letter) => letter.toUpperCase());

export function parseLocator(page, text) {
  const reader = new Reader(text);
  let target = page;
  reader.take(/\s*(?:await\s+)?page\s*\./iy);
  try {
    do {
      const method = METHODS.get(reader.name()?.replaceAll('_', '').toLowerCase());
      if (!method) return undefined;
      const values = [], options = {};
      if (reader.has('(')) {
        while (!reader.has(')')) {
          const argument = reader.argument();
          if (argument.options) Object.assign(options, argument.options);
          else values.push(argument.value);
          if (!reader.has(',')) { reader.need(')'); break; }
        }
      } else if (!['first', 'last', 'contentFrame'].includes(method)) return undefined;
      if (typeof target[method] !== 'function') return undefined;
      target = target[method](...values, ...(Object.keys(options).length ? [options] : []));
    } while (reader.has('.'));
    reader.space();
    return reader.at === text.length && typeof target.click === 'function' ? target : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return undefined;
    throw error;
  }
}

// The page cannot see into a cross-origin or data: frame, but the snapshot
// numbers its elements. Ask each frame for the reference.
async function findInFrames(scope, ref, depth = 0) {
  const owners = scope.locator('iframe, frame');
  const total = depth < 5 ? await owners.count().catch(() => 0) : 0;
  for (let index = 0; index < total; index++) {
    const frame = owners.nth(index).contentFrame();
    const locator = frame.locator('aria-ref=' + ref);
    // A frame without a live document has no elements to offer.
    if (await locator.count().catch(() => 0) === 1) return locator;
    const nested = await findInFrames(frame, ref, depth + 1);
    if (nested) return nested;
  }
}

export async function resolveTarget(page, text) {
  if (/^(?:f\d+)?e\d+$/.test(text)) {
    const locator = page.getByRef(text);
    try {
      return {locator, code:(await locator.normalize()).toString()};
    } catch (error) {
      if (!/No element matching/.test(error.message)) throw error;
      const found = text.startsWith('f') && await findInFrames(page, text);
      // Naming the element must not capture a snapshot. That would drop the reference.
      if (found) return {locator:found, code:(await page._normalizeAriaSnapshotRef(found._selector)).toString()};
      throw Error(`Ref ${text} not found in the current page snapshot. Try capturing new snapshot.`);
    }
  }
  const locator = parseLocator(page, text) ?? page.locator(text);
  const ref = /\[ref=((?:f\d+)?e\d+)\]/.exec(text)?.[1];
  const hint = ref && ` To use the element with [ref=${ref}] from the page snapshot, pass "${ref}" as the target.`;
  let count;
  try {
    count = await locator.count();
  } catch (error) {
    if (!/SyntaxError|while parsing|Unknown engine|not a valid selector/i.test(error.message)) throw error;
    throw Error(`"${text}" is not a valid target.` +
      (hint ?? ` Use a ref from the page snapshot (e.g. "e5"), a CSS selector, or a locator (e.g. "getByRole('button', { name: 'Submit' })").`));
  }
  if (!count) throw Error(`"${text}" does not match any elements.` + (hint ?? ''));
  return {locator, code:locator.toString()};
}
