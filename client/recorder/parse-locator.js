// Parse inspector input as data. Only explicitly listed calls can build selectors.
import { Queries, textValue } from '../locators.js';

const textMethods = ['getByText','getByLabel','getByAltText','getByTitle','getByPlaceholder'];
const methods = [...textMethods, 'getByRole','getByTestId','getByRef','locator','frameLocator',
  'first','last','nth','filter','visible','contentFrame','owner','describe','and','or','within'];
const roleKeys = ['checked','disabled','selected','expanded','includeHidden','level','name','description','pressed','exact'];
const filters = ['hasText','hasNotText','has','hasNot','visible'];
const title = s => s[0].toUpperCase() + s.slice(1);
const snake = s => s.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const query = Object.assign(new Queries(), {_query: selector => selector});
// Each nested selector re-escapes the previous JSON string.
function quoted(value) {
  if (value.length > 256 * 1024) throw RangeError('Nested locator too large');
  return JSON.stringify(value);
}

export function parseLocator(text, language) {
  const input = text.trim().replace(/^(?:await\s+)?page\s*\.\s*/i, '');
  return testId => {
    if (language) return read(input, language, testId);
    // Standalone callers may have no selected inspector language.
    let firstError;
    for (const candidate of ['javascript','python','java','csharp']) {
      try { return read(input, candidate, testId); }
      catch (error) { firstError ??= error; }
    }
    throw firstError;
  };
}

export function locatorOrSelector(text, language, testId) {
  if (!/^\s*\.?\w+\s*\(/.test(text)) return text;
  return parseLocator(text, language)(testId);
}

function read(input, language, testId) {
  const py = language === 'python', cs = language === 'csharp', java = language === 'java', js = language === 'javascript';
  const spelling = key => cs ? title(key) : py ? snake(key) + (['and','or'].includes(key) ? '_' : '') : key;
  let rest = input;
  function fail() { throw SyntaxError('Unsupported locator near ' + rest.slice(0, 100)); }
  function take(pattern) {
    const m = pattern.exec(rest);
    if (!m) return;
    rest = rest.slice(m[0].length).trimStart();
    return m[0];
  }
  const need = pattern => take(pattern) ?? fail();
  const word = () => need(/^[a-zA-Z_]\w*/);
  function string() {
    const raw = py && take(/^r(?=["'])/);
    const verbatim = cs && take(/^@(?=")/);
    const quote = rest[0];
    if (!(js ? /^["'`]/ : py ? /^["']/ : /^"/).test(rest)) fail();
    rest = rest.slice(1);
    let value = '';
    for (let i = 0; i < rest.length; i++) {
      const c = rest[i];
      if (c === quote) {
        if (verbatim && rest[i+1] === quote) { value += quote; i++; continue; }
        rest = rest.slice(i+1).trimStart();
        return value;
      }
      if (quote === '`' && c === '$' && rest[i+1] === '{') fail();
      if (c !== '\\' || verbatim) { value += c; continue; }
      const code = rest[++i];
      if (raw) { value += code === quote ? quote : '\\' + code; continue; }
      if ('uxU'.includes(code)) {
        const size = code === 'x' ? 2 : code === 'U' ? 8 : 4;
        const digits = js && code === 'u' && rest[i+1] === '{'
          ? /^\{([\da-f]+)\}/i.exec(rest.slice(i+1))
          : new RegExp('^([0-9a-f]{' + size + '})','i').exec(rest.slice(i+1));
        if (!digits) fail();
        value += String.fromCodePoint(parseInt(digits[1],16));
        i += digits[0].length;
      } else value += ({n:'\n',r:'\r',t:'\t',b:'\b',f:'\f',v:'\v',0:'\0'})[code] ??
        (py && !['"', "'", '\\'].includes(code) ? '\\' + code : code);
    }
    fail();
  }
  function pattern() {
    if (js && rest.startsWith('/')) {
      const literal = need(/^\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\[])*\/[a-z]*/);
      const end = literal.lastIndexOf('/');
      return new RegExp(literal.slice(1,end), literal.slice(end+1));
    }
    need(/^\(/);
    const source = string();
    let flags = '';
    if (take(/^,/)) {
      if (js) flags = string();
      else {
        if (py) take(/^flags\s*=/);
        do {
          need(py ? /^re\s*\./ : java ? /^Pattern\s*\./ : /^RegexOptions\s*\./);
          const names = py ? {I:'i',IGNORECASE:'i',M:'m',MULTILINE:'m',S:'s',DOTALL:'s'} :
            java ? {CASE_INSENSITIVE:'i',MULTILINE:'m',DOTALL:'s'} : {IgnoreCase:'i',Multiline:'m',Singleline:'s'};
          flags += names[word()] ?? fail();
        } while (take(/^\|/));
      }
    }
    need(/^\)/);
    return new RegExp(source, flags);
  }
  function value(type) {
    if (type === 'locator') return chain(true);
    if (type === 'number') return Number(need(/^-?\d+/));
    if (type === 'boolean') return /^true$/i.test(need(py ? /^(True|False)\b/ : /^(true|false)\b/));
    if (type === 'text' && (js ? rest.startsWith('/') || take(/^new\s+RegExp\b/) :
      py ? take(/^re\s*\.\s*compile\b/) : java ? take(/^Pattern\s*\.\s*compile\b/) : take(/^new\s+Regex\b/)))
      return pattern();
    return string();
  }
  function options(keys) {
    const result = Object.create(null);
    if (java) need(/^new\s+\w+\s*\.\s*\w+Options\s*\(\s*\)/);
    if (cs) need(/^new(?:\s+\w+Options(?:\s*\(\s*\))?|\s*\(\s*\))/);
    if (js || cs) need(/^\{/);
    while (java ? take(/^\.\s*set/) : !rest.startsWith(py ? ')' : '}')) {
      const name = word();
      const key = keys.find(k => (java ? title(k) : spelling(k)) === (cs ? name.replace(/Regex$/, '') : name));
      if (!key || key in result) fail();
      need(java ? /^\(/ : js ? /^:/ : /^=/);
      const type = ['has','hasNot'].includes(key) ? 'locator' : key === 'level' ? 'number' :
        ['name','description','hasText','hasNotText'].includes(key) ? 'text' : 'boolean';
      if (['checked','pressed'].includes(key) && /^["']/.test(rest)) {
        if (string() !== 'mixed') fail();
        result[key] = 'mixed';
      } else result[key] = value(type);
      if (java) need(/^\)/);
      else if (!take(/^,/)) break;
    }
    if (js || cs) need(/^\}/);
    return result;
  }
  function chain(nested) {
    let parts = [], frame = false, any = false;
    const join = () => parts.join(' >> ');
    do {
      const token = word();
      const method = methods.find(m => spelling(m) === token);
      const page = !parts.length;
      const index = ['first','last','nth'].includes(method);
      const property = (cs || py) && ['first','last','visible','contentFrame','owner'].includes(method);
      if (!property) need(/^\(/);
      const empty = property || rest.startsWith(')');
      const opts = keys => !take(/^,/) || ((py || js) && rest.startsWith(')')) ? {} : options(keys);
      if (method === 'frameLocator' && empty && page) {
        any = frame = true;
        parts.push('internal:control=any-frame');
      } else if (index && !page && !any) {
        parts.push('nth=' + (method === 'nth' ? value('number') : method === 'first' ? 0 : -1));
      } else if (method === 'owner' && frame && !any) {
        frame = false;
      } else if (method === 'contentFrame' && !page && !frame) {
        frame = true;
      } else {
        if (frame && !any) parts.push('internal:control=enter-frame');
        const inFrame = frame;
        frame = any = false;
        if (method === 'frameLocator') {
          parts.push(string().replace(/^css=/,''));
          frame = true;
        } else if (method === 'getByRef' && page) {
          const ref = string();
          if (!/^(?:f\d+)?e\d+$/.test(ref)) fail();
          parts.push('aria-ref=' + ref);
        } else if (method === 'getByTestId') {
          if (!/^[\w.:-]+(?:,[\w.:-]+)*$/.test(testId)) fail();
          parts.push('internal:testid=[' + (testId.includes(',') ? quoted(testId) : testId) + '=' + textValue(value('text'),true,true) + ']');
        } else if (method === 'getByRole') {
          const role = java || cs ? (need(/^AriaRole\s*\./), word().toLowerCase()) : string();
          parts.push(query.getByRole(role, opts(roleKeys)));
        } else if (textMethods.includes(method)) {
          parts.push(query[method](value('text'), opts(['exact'])));
        } else if (method === 'locator' || (method === 'filter' && !page && !inFrame)) {
          let o;
          if (method === 'locator') {
            if (/^(?:r|@)?["'`]/.test(rest)) parts.push(string().replace(/^css=/,'').replace(/^xpath=(?=\/\/)/,''));
            else if (!page) parts.push(inFrame ? chain(true) : 'internal:chain=' + quoted(chain(true)));
            else fail();
            o = opts(filters.slice(0,-1));
          } else o = empty ? {} : options(filters);
          for (const key of filters) {
            if (!(key in o)) continue;
            const op = snake(key).replaceAll('_','-');
            parts.push(key === 'visible' ? 'visible=' + o[key] : 'internal:' + op + '=' +
              (key.endsWith('Text') ? textValue(o[key],false) : quoted(o[key])));
          }
        } else if (page || inFrame) fail();
        else if (method === 'visible') parts.push('visible=true');
        else if (method === 'describe') parts.push('internal:describe=' + quoted(string()));
        else if (method === 'within') parts = [chain(true), 'internal:chain=' + quoted(join())];
        else if (method === 'and' || method === 'or') parts.push('internal:' + method + '=' + quoted(chain(true)));
        else fail();
      }
      if (!property) {
        if (js || py) take(/^,/);
        need(/^\)/);
      }
    } while (take(/^\./));
    if (nested && frame) fail();
    if (frame && !any) parts.push('internal:control=enter-frame');
    return join();
  }
  const result = chain(false);
  if (rest) fail();
  return result;
}
