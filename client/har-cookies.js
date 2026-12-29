export function nameValue(text) {
  const at = text.indexOf('=');
  return at < 0 ? {name:'', value:text.trim()} : {name:text.slice(0, at).trim(), value:text.slice(at + 1).trim()};
}

export function isoDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function parseCookie(text) {
  const [pair, ...attributes] = text.split(/; */);
  const cookie = nameValue(pair);
  let maxAge;
  for (const attribute of attributes) {
    const at = attribute.indexOf('=');
    const name = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at < 0 ? '' : attribute.slice(at + 1).trim();
    if (name === 'domain' || name === 'path') cookie[name] = value;
    else if (name === 'expires') cookie.expires = isoDate(value);
    else if (name === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    else if (name === 'httponly') cookie.httpOnly = true;
    else if (name === 'secure') cookie.secure = true;
    else if (name === 'samesite') cookie.sameSite = value;
  }
  if (maxAge !== undefined) {
    // Max-Age wins regardless of attribute order. Bound it to the Date range.
    cookie.expires = isoDate(Math.min(8.64e15, Date.now() + Math.max(0, maxAge) * 1000));
  }
  return cookie;
}
