// Applies the locateOnlyVisible context option to a locator's selector. The
// source of every part is kept, so the browser still reports syntax errors.
const nested = /^\s*(\*?(?:internal:(?:has|has-not|and|or|chain)|left-of|right-of|above|below|near))\s*=([^]*)$/;
const nameOf = part => /^\s*\*?([\w\-+:]+)\s*=/.exec(part)?.[1];

// Same quoting rules as parseSelectorString in the bundled selector parser.
function split(selector) {
  const parts = [];
  let start = 0, quote;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '\\') i++;
    else if (c === quote) quote = undefined;
    else if (quote) continue;
    // Quotes inside an unquoted text selector are ordinary characters.
    else if ('"\'`'.includes(c) && !/^\s*text\s*=./.test(selector.slice(start, i))) quote = c;
    else if (c === '>' && selector[i + 1] === '>') {
      parts.push(selector.slice(start, i).trim());
      start = ++i + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts;
}

function restrictNested(part, depth) {
  const [, name, body] = nested.exec(part) ?? [];
  if (!name) return part;
  let args;
  try { args = JSON.parse('[' + body + ']'); } catch { return part; }
  if (typeof args[0] !== 'string') return part;
  args[0] = restrictToVisible(args[0], depth, false);
  return name + '=' + args.map(arg => JSON.stringify(arg)).join(', ');
}

// Frame objects address their document by index among all iframes, one step per
// level. These generated steps must not skip hidden iframes.
export function restrictToVisible(selector, depth = 0, result = true) {
  const step = 'iframe, frame >> nth=\\d+ >> internal:control=enter-frame >> ';
  const prefix = depth ? new RegExp('^(?:' + step + '){' + depth + '}').exec(selector)?.[0] ?? '' : '';
  const parts = [];
  let last; // Name of the last part other than nth and describe.
  const addVisible = () => {
    if (last === undefined || last === 'visible' || last === 'internal:control') return;
    parts.push('visible=true');
    last = 'visible';
  };
  for (const part of split(selector.slice(prefix.length))) {
    const name = nameOf(part) ?? 'css';
    if (name === 'nth') addVisible();
    else if (name !== 'internal:describe') last = name;
    parts.push(restrictNested(part, depth));
  }
  if (result) addVisible();
  return prefix + parts.join(' >> ');
}
