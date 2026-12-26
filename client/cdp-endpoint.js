// Endpoints for connectOverCDP. Only a caller-supplied loopback address with an
// explicit port is accepted. Nothing here searches for browsers or ports.

export function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

export function checkEndpoint(value, protocols) {
  const url = new URL(value);
  if (!protocols.includes(url.protocol))
    throw Error('Unsupported CDP endpoint protocol ' + url.protocol + ' Use ' + protocols.map(p => p + '//').join(', '));
  if (!isLoopback(url.hostname) || !url.port)
    throw Error('connectOverCDP only supports a loopback address with an explicit port, for example http://127.0.0.1:9222');
  if (url.username || url.password) throw Error('Credentials in a CDP endpoint are not supported');
  return url;
}

export function versionURL(endpoint) {
  const url = new URL(endpoint);
  url.pathname += (url.pathname.endsWith('/') ? '' : '/') + 'json/version/';
  return url;
}
