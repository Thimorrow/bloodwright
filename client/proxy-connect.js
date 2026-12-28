// Open a TCP connection to a host, directly or through the caller's proxy.
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, isIP, isIPv4 } from 'node:net';

/** Read exactly `size` bytes. Later bytes stay in the socket for its next reader. */
export async function take(socket, size) {
  for (;;) {
    const chunk = socket.read(size);
    if (chunk?.length === size) return chunk;
    if (chunk || socket.readableEnded || socket.destroyed) throw Error('Connection closed');
    await new Promise(resolve => {
      const events = ['readable', 'end', 'close', 'error'];
      const wake = () => {
        for (const name of events) socket.off(name, wake);
        resolve();
      };
      for (const name of events) socket.on(name, wake);
    });
  }
}

/** The host and its subdomains match, as for API requests. */
export function bypassesProxy(host, bypass) {
  return (bypass ?? '').split(',').map(entry => entry.trim().toLowerCase()).some(entry =>
    entry && ('.' + host.toLowerCase()).endsWith(entry.startsWith('.') ? entry : '.' + entry));
}

/** HTTPS_PROXY or ALL_PROXY, unless NO_PROXY names the host. */
export function environmentProxy(host, port, env = process.env) {
  const value = name => env[name.toLowerCase()] || env[name] || '';
  const server = value('HTTPS_PROXY') || value('ALL_PROXY');
  if (!server) return undefined;
  for (const entry of value('NO_PROXY').toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    if (entry === '*') return undefined;
    const [, name, only] = entry.match(/^(.*?)(?::(\d+))?$/);
    if (only && Number(only) !== port) continue;
    const suffix = name.replace(/^\*/, '');
    if (suffix.startsWith('.') || name !== suffix ? host.toLowerCase().endsWith(suffix) : host.toLowerCase() === suffix) return undefined;
  }
  let url;
  try { url = new URL(/^\w+:\/\//.test(server) ? server : 'http://' + server); }
  catch { throw Error('Invalid proxy address in the environment'); }
  return {server:url.protocol + '//' + url.host,
    username:decodeURIComponent(url.username), password:decodeURIComponent(url.password)};
}

function dial(host, port, signal) {
  return new Promise((resolve, reject) => {
    // Node's default of 250 ms per address is too short for slow networks.
    const socket = connect({host, port, signal, autoSelectFamily:true, autoSelectFamilyAttemptTimeout:5000});
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

function httpTunnel(proxy, url, host, port, signal) {
  const target = (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
  const headers = {Host:target};
  if (proxy.username)
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(proxy.username + ':' + (proxy.password ?? '')).toString('base64');
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
      host:url.hostname.replace(/^\[|\]$/g, ''), port:url.port || undefined, method:'CONNECT', path:target, headers, signal, agent:false,
    });
    request.once('error', reject);
    request.once('response', response => {
      response.destroy();
      reject(Error('Unexpected answer from the proxy: ' + response.statusCode));
    });
    request.once('connect', (response, socket, head) => {
      if (response.statusCode !== 200) {
        socket.destroy();
        return reject(Error('The proxy refused the tunnel: ' + response.statusCode));
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.end();
  });
}

// The proxy resolves the name, also for socks4: and socks5: addresses.
async function socksTunnel(socket, version, host, port) {
  const portBytes = Buffer.from([port >> 8, port & 255]);
  const name = Buffer.from(host);
  const ipv4 = isIPv4(host) && Buffer.from(host.split('.').map(Number));
  if (version === 4) {
    socket.write(Buffer.concat([Buffer.from([4, 1]), portBytes, ipv4 || Buffer.from([0, 0, 0, 1]), Buffer.from([0]),
      ...(ipv4 ? [] : [name, Buffer.from([0])])]));
    const [, status] = await take(socket, 8);
    if (status !== 90) throw Error('The SOCKS proxy refused the connection: ' + status);
    return;
  }
  socket.write(Buffer.from([5, 1, 0]));
  if ((await take(socket, 2))[1] !== 0) throw Error('The SOCKS proxy requires authentication');
  if (name.length > 255) throw Error('The host name is too long for SOCKS');
  const address = ipv4 ? Buffer.concat([Buffer.from([1]), ipv4])
    : isIP(host) === 6 ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
    : Buffer.concat([Buffer.from([3, name.length]), name]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, portBytes]));
  const [, status, , type] = await take(socket, 4);
  if (status !== 0) throw Error('The SOCKS proxy refused the connection: ' + status);
  await take(socket, (type === 1 ? 4 : type === 4 ? 16 : (await take(socket, 1))[0]) + 2);
}

function ipv6Bytes(host) {
  // The URL parser also turns an embedded IPv4 address into two groups.
  const [head, tail] = new URL('http://[' + host + ']').hostname.slice(1, -1).split('::').map(part => part ? part.split(':') : []);
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return Buffer.from(groups.map(group => group.padStart(4, '0')).join(''), 'hex');
}

/**
 * `proxy` are normalized settings. A failing proxy never leads to a direct
 * connection. `signal` also closes an established connection.
 */
export async function connectThrough(proxy, host, port, signal) {
  const chosen = proxy ? (bypassesProxy(host, proxy.bypass) ? undefined : proxy) : environmentProxy(host, port);
  if (!chosen) return dial(host, port, signal);
  const url = new URL(chosen.server);
  if (url.protocol === 'http:' || url.protocol === 'https:') return httpTunnel(chosen, url, host, port, signal);
  const version = {'socks4:':4, 'socks4a:':4, 'socks5:':5, 'socks5h:':5}[url.protocol];
  if (!version) throw Error('Unsupported proxy protocol ' + url.protocol);
  const socket = await dial(url.hostname.replace(/^\[|\]$/g, ''), Number(url.port) || 1080, signal);
  socket.on('error', () => {});
  try { await socksTunnel(socket, version, host, port); }
  catch (error) { socket.destroy(); throw error; }
  return socket;
}
