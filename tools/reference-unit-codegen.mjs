const capitalize = text => text[0].toUpperCase() + text.slice(1);

function jsString(value) {
  const content = JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'");
  return "'" + content + "'";
}

function javaCall(method, url, options) {
  const setters = [];
  for (const [name, value] of options) {
    if (Array.isArray(value)) {
      const setter = name === 'params' ? 'setQueryParam' : 'setHeader';
      for (const [key, text] of value)
        setters.push(`.${setter}(${JSON.stringify(key)}, ${JSON.stringify(text)})`);
    } else {
      setters.push(`.set${capitalize(name)}(${JSON.stringify(value)})`);
    }
  }
  const args = setters.length ? ', RequestOptions.create()\n  ' + setters.join('\n  ') + '\n' : '';
  return `request.${method}(${JSON.stringify(url)}${args});`;
}

function render(language, method, url, options) {
  if (language === 'java') return javaCall(method, url, options);
  const csharp = language === 'csharp';
  const python = language === 'python';
  const quote = language === 'javascript' ? jsString : JSON.stringify;
  const object = csharp ? 'new() {' : '{';
  const call = csharp ? `request.${capitalize(method)}Async` : `page.request.${method}`;
  const fields = options.map(([name, value]) => {
    const prefix = csharp ? capitalize(name) + ' = ' : name + (python ? '=' : ': ');
    if (!Array.isArray(value)) return prefix + quote(value);
    const entries = value.map(([key, text]) => {
      if (csharp) return `[${quote(key)}] = ${quote(text)}`;
      const bare = !python && /^[a-zA-Z_$][\w$]*$/.test(key);
      const label = !python && key === '__proto__' ? '[' + quote(key) + ']' : bare ? key : quote(key);
      return label + ': ' + quote(text);
    });
    return prefix + object + '\n    ' + entries.join(',\n    ') + '\n  }';
  });
  let args = quote(url);
  if (fields.length) {
    const block = fields.join(',\n  ');
    args = python ? `\n  ${args},\n  ${block}\n` : `${args}, ${object}\n  ${block}\n}`;
  }
  return `await ${call}(${args})` + (python ? '' : ';');
}

export function getAPIRequestCodeGen(language) {
  if (!['javascript', 'python', 'csharp', 'java'].includes(language))
    throw new Error('Unsupported request language: ' + language);
  return {
    generatePlaywrightRequestCall({url, method, headers}, body) {
      const verb = method.toLowerCase();
      const direct = ['get', 'post', 'put', 'patch', 'delete', 'head'].includes(verb);
      const params = [...new URL(url).searchParams];
      const options = [];
      if (!direct) options.push(['method', verb]);
      if (params.length) options.push(['params', params]);
      if (body !== undefined) options.push(['data', body]);
      if (headers.length) options.push(['headers', headers.map(({name, value}) => [name, value])]);
      return render(language, direct ? verb : 'fetch', url.split(/[?#]/, 1)[0], options);
    },
  };
}
