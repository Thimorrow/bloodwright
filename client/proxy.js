// The `proxy` option of launch() and newContext(), with Playwright's rules.

export function normalizeProxySettings(proxy) {
  if (proxy === undefined) return undefined;
  if (proxy === null || typeof proxy !== 'object')
    throw new TypeError(`proxy: expected object, got ${proxy === null ? 'null' : typeof proxy}`);
  const {server, bypass, username, password} = proxy;
  for (const [name, value] of Object.entries({server, bypass, username, password})) {
    if (typeof value !== 'string' && (value !== undefined || name === 'server'))
      throw new TypeError(`proxy.${name}: expected string, got ${typeof value}`);
  }
  let url;
  try {
    // '127.0.0.1:8080' is not a URL, and 'localhost:8080' is one without a host.
    url = new URL(server);
    if (!url.host || !url.protocol) url = new URL('http://' + server);
  } catch { url = new URL('http://' + server); }
  if (username || password) {
    if (url.protocol === 'socks4:') throw Error('Socks4 proxy protocol does not support authentication');
    if (url.protocol === 'socks5:') throw Error('Browser does not support socks5 proxy authentication');
  }
  return {
    server: url.protocol + '//' + url.host,
    bypass: bypass && bypass.split(',').map(host => host.trim()).join(','),
    username, password,
  };
}

export function launchProxy(proxy) {
  // Once a placeholder for "every context sets its own proxy".
  if (proxy?.server === 'per-context' || proxy?.server === 'http://per-context') return undefined;
  return normalizeProxySettings(proxy);
}

// WebKit on macOS does not answer the proxy's challenge itself. Playwright
// sends the login with every request, also to hosts in the bypass list.
export function proxyLogin(engine, proxy) {
  if (engine !== 'webkit' || process.platform !== 'darwin' || !proxy?.username) return [];
  const value = 'Basic ' + Buffer.from(proxy.username + ':' + (proxy.password ?? '')).toString('base64');
  return [{name:'Proxy-Authorization', value}];
}

// Firefox takes the host and the port separately. Parse the URL only here.
export function driverProxy(proxy) {
  if (!proxy) return undefined;
  const {protocol, hostname, port} = new URL(proxy.server);
  return {...proxy, host:hostname, port:Number(port) || {'http:':80, 'https:':443}[protocol]};
}
