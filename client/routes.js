import { STATUS_CODES } from 'node:http';

export function rule(pattern, handler) {
  if (typeof handler !== 'function' || typeof pattern !== 'string' || !pattern || /[{}?\\]/.test(pattern))
    throw new TypeError('Expected a URL or simple * / ** glob and a route callback');
  const source = pattern.split(/(\*\*|\*)/).map(piece => {
    if (piece === '**') return '.*';
    if (piece === '*') return '[^/]*';
    return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return {pattern, handler, matches: new RegExp('^' + source + '$')};
}

export async function resolveRoute(rules, event) {
  const match = rules.findLast(r => r.matches.test(event.url));
  if (!match) return { action: 'continue' };
  const request = {
    url: () => event.url,
    method: () => event.method,
    resourceType: () => event.resource.toLowerCase(),
    postData: () => event.post || null,
  };
  let result;
  const set = value => {
    if (result) throw new Error('Route already handled');
    result = value;
    return Promise.resolve();
  };
  const route = {
    request: () => request,
    continue: () => set({action:'continue'}),
    abort: () => set({action:'abort'}),
    fulfill({status = 200, json, body = '', contentType, headers = {}} = {}) {
      if (!Number.isInteger(status) || !STATUS_CODES[status]) throw new RangeError('Invalid response status');
      const fields = new Map(Object.entries(headers).map(([k,v]) => [k.toLowerCase(), String(v)]));
      if (json !== undefined) {
        body = JSON.stringify(json);
        contentType ??= 'application/json';
      }
      if (contentType) fields.set('content-type', contentType);
      const encoded = Buffer.from(body).toString('base64');
      if (encoded.length > 15000000) throw new RangeError('Route body too large');
      return set({action:'fulfill',status,body:encoded,headers:Array.from(fields, ([name,value]) => ({name,value}))});
    },
  };
  await match.handler(route, request);
  if (!result) throw new Error('Route callback did not fulfill, abort or continue the request');
  return result;
}
