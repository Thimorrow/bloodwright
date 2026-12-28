// Print the selector strings produced by the in-page helper as locator calls.
// Everything in a selector can originate from a web page: always quote it.
export const quoteJS = s => "'" + JSON.stringify(s).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'") + "'";
const quote = s => JSON.stringify(s);
const title = s => s[0].toUpperCase() + s.slice(1);

export function splitSelector(selector) {
  const parts = [];
  let start = 0, open = '';
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '\\') i++;
    else if (open) { if (c === open) open = ''; }
    else if (c === '"' || c === "'" || c === '`') open = c;
    else if (selector.startsWith(' >> ', i)) {
      parts.push(selector.slice(start, i));
      start = i + 4;
      i += 3;
    }
  }
  return [...parts, selector.slice(start)];
}

function textMatch(source) {
  const regex = /^\/([\s\S]*)\/([a-z]*)$/.exec(source);
  if (regex) return {value:{source:regex[1], flags:regex[2]}, exact:false};
  const text = /^"([\s\S]*)"([is]?)$/.exec(source);
  if (!text) return;
  let value;
  try { value = JSON.parse('"' + text[1] + '"'); }
  catch { value = text[1].replace(/\\([\s\S])/g, '$1'); }
  return {value, exact:text[2] === 's'};
}

function attributes(source) {
  const result = [];
  const pattern = /\[("[^"]*"|[\w-]+)=("(?:\\[\s\S]|[^"\\])*"[is]?|\/(?:\\[\s\S]|[^/\\])*\/[a-z]*|[^\]]*)\]/y;
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match) return;
    result.push([match[1].replaceAll('"', ''), match[2]]);
  }
  return result;
}

const byAttribute = {placeholder:'Placeholder', alt:'AltText', title:'Title'};
function parsePart(part) {
  const plain = {kind:'default', body:part};
  const [, engine, body] = /^([\w:-]+)=([\s\S]*)$/.exec(part) || [];
  if (engine === 'nth') return body === '0' ? {kind:'first', body:''} : body === '-1' ? {kind:'last', body:''} : {kind:'nth', body};
  if (engine === 'visible') return {kind:'visible', body};
  if (engine === 'internal:control') return {kind:body === 'any-frame' ? 'any-frame' : 'frame', body:''};
  const text = {'internal:text':'text', 'internal:label':'label', 'internal:has-text':'has-text', 'internal:has-not-text':'has-not-text'}[engine];
  if (text) {
    const match = textMatch(body);
    return match ? {kind:text, body:match.value, exact:match.exact} : plain;
  }
  if (engine === 'internal:role') {
    const role = /^[\w-]+/.exec(body)?.[0];
    const attrs = role && attributes(body.slice(role.length));
    if (!attrs) return plain;
    const item = {kind:'role', body:role, attrs:[], exact:false};
    for (const [name, value] of attrs) {
      if (name === 'name' || name === 'description') {
        const match = textMatch(value);
        if (!match) return plain;
        item[name] = match.value;
        item.exact ||= match.exact;
      } else item.attrs.push({name:name === 'include-hidden' ? 'includeHidden' : name, value:value === 'true' ? true : value === 'false' ? false : +value});
    }
    return item;
  }
  if (engine === 'internal:testid' || engine === 'internal:attr') {
    const [[name, value] = []] = attributes(body) || [];
    const match = value && textMatch(value);
    if (match && engine === 'internal:testid') return {kind:'test-id', body:match.value};
    if (match && byAttribute[name]) return {kind:name, body:match.value, exact:match.exact};
  }
  return plain;
}

const js = {
  regex: r => '/' + r.source + '/' + r.flags,
  value: v => typeof v === 'string' ? quoteJS(v) : v?.source !== undefined ? js.regex(v) : String(v),
  call(name, body, options) {
    const list = options.map(([k, v]) => k + ': ' + js.value(v)).join(', ');
    return name + '(' + js.value(body) + (list ? ', { ' + list + ' }' : '') + ')';
  },
  plain: {frame:'contentFrame()', 'any-frame':'frameLocator()', first:'first()', last:'last()'},
  nth: n => 'nth(' + n + ')',
  filter: (k, v) => 'filter({ ' + k + ': ' + js.value(v) + ' })',
};
const snake = s => s.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const python = {
  value(v) {
    if (typeof v === 'boolean') return v ? 'True' : 'False';
    if (v?.source !== undefined) return 're.compile(' + quote(v.source) + (v.flags.includes('i') ? ', re.IGNORECASE' : '') + ')';
    return JSON.stringify(v);
  },
  call: (name, body, options) => snake(name) + '(' + [python.value(body), ...options.map(([k, v]) => snake(k) + '=' + python.value(v))].join(', ') + ')',
  plain: {frame:'content_frame', 'any-frame':'frame_locator()', first:'first', last:'last'},
  nth: n => 'nth(' + n + ')',
  filter: (k, v) => 'filter(' + snake(k) + '=' + python.value(v) + ')',
};
const java = {
  value: v => v?.source !== undefined
    ? 'Pattern.compile(' + quote(v.source) + (v.flags.includes('i') ? ', Pattern.CASE_INSENSITIVE' : '') + ')' : JSON.stringify(v),
  call(name, body, options, owner) {
    const first = name === 'getByRole' ? 'AriaRole.' + body.toUpperCase() : java.value(body);
    const list = options.map(([k, v]) => '.set' + title(k) + '(' + java.value(v) + ')').join('');
    return name + '(' + first + (list ? ', new ' + owner + '.' + title(name) + 'Options()' + list : '') + ')';
  },
  plain: {frame:'contentFrame()', 'any-frame':'frameLocator()', first:'first()', last:'last()'},
  nth: n => 'nth(' + n + ')',
  filter: (k, v) => 'filter(new Locator.FilterOptions().set' + title(k) + '(' + java.value(v) + '))',
};
const csharp = {
  value: v => v?.source !== undefined
    ? 'new Regex(' + quote(v.source) + (v.flags.includes('i') ? ', RegexOptions.IgnoreCase' : '') + ')' : JSON.stringify(v),
  key: (k, v) => title(k) + (v?.source !== undefined ? 'Regex' : ''),
  call(name, body, options) {
    const first = name === 'getByRole' ? 'AriaRole.' + title(body) : csharp.value(body);
    const list = options.map(([k, v]) => csharp.key(k, v) + ' = ' + csharp.value(v)).join(', ');
    return title(name) + '(' + first + (list ? ', new() { ' + list + ' }' : '') + ')';
  },
  plain: {frame:'ContentFrame', 'any-frame':'FrameLocator()', first:'First', last:'Last'},
  nth: n => 'Nth(' + n + ')',
  filter: (k, v) => 'Filter(new() { ' + csharp.key(k, v) + ' = ' + csharp.value(v) + ' })',
};
const printers = {javascript:js, python, java, csharp};
const methods = {text:'getByText', label:'getByLabel', role:'getByRole', 'test-id':'getByTestId',
  placeholder:'getByPlaceholder', alt:'getByAltText', title:'getByTitle', default:'locator'};
const filters = {'has-text':'hasText', 'has-not-text':'hasNotText', visible:'visible'};

export function formatLocator(language, selector) {
  const print = printers[language];
  if (!print) throw Error('Unknown locator language: ' + language);
  let owner = 'Page';
  return splitSelector(selector).map(parsePart).map(part => {
    const scope = owner;
    owner = part.kind === 'frame' || part.kind === 'any-frame' ? 'FrameLocator' : 'Locator';
    if (print.plain[part.kind]) return print.plain[part.kind];
    if (part.kind === 'nth') return print.nth(+part.body);
    if (filters[part.kind]) return print.filter(filters[part.kind], part.kind === 'visible' ? part.body === 'true' : part.body);
    const options = [];
    for (const key of ['name', 'description']) if (part[key] !== undefined) options.push([key, part[key]]);
    if (part.exact) options.push(['exact', true]);
    for (const {name, value} of part.attrs || []) options.push([name, value]);
    return print.call(methods[part.kind], part.body, options, scope);
  }).join('.');
}

// A terminal description labels the whole locator. Descriptions on
// intermediate steps do not change which elements the selector matches.
export function locatorDescription(language, selector) {
  const parts = splitSelector(selector);
  const marker = 'internal:describe=';
  try {
    if (parts.at(-1).startsWith(marker)) {
      const description = JSON.parse(parts.at(-1).slice(marker.length));
      if (typeof description === 'string' && description) return description;
    }
    const query = parts.filter(part => !part.startsWith(marker)).join(' >> ');
    return formatLocator(language, query);
  } catch {
    return selector;
  }
}

// The structured form used by the JSONL output.
export function describeLocator(selector) {
  let next;
  for (const {kind, body, attrs, exact, ...rest} of splitSelector(selector).map(parsePart).reverse()) {
    const options = {...rest, ...(attrs && {attrs}), ...(exact !== undefined && {exact})};
    next = {kind, body:body?.source !== undefined ? js.regex(body) : body, options, ...(next && {next})};
  }
  return next;
}

export { parseLocator } from './parse-locator.js';
