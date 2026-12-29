// The `clientCertificates` option of browser contexts.
//
// No engine lets a client supply certificates. As in Playwright, each context
// with this option gets its own SOCKS5 proxy on 127.0.0.1. It ends the
// browser's TLS connection with a local certificate and opens a second one to
// the server, with the client certificate of exactly that origin. The browser
// cannot check the server any more, so this module does. Plain HTTP passes
// through unchanged. Based on Playwright's socksClientCertificatesInterceptor.ts.
import { once } from 'node:events';
import { performServerHandshake } from 'node:http2';
import { createServer as createSocketServer, isIP } from 'node:net';
import { connect as connectTLS, createSecureContext, createServer as createTLSServer } from 'node:tls';
import { loadClientCertificates, tlsCertificateError } from './api.js';
import { createLocalCertificate } from './local-certificate.js';
import { normalizeProxySettings } from './proxy.js';
import { connectThrough, take } from './proxy-connect.js';

const REPLAY_LIMIT = 64 * 1024;
const TLS_HANDSHAKE = 0x16;
const ignore = () => {};
let localContext;

function originOf(host, port) {
  return new URL('https://' + (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port).origin;
}

/** One TLS context per origin, with all certificates given for it. */
export function certificateContexts(certificates) {
  const origins = Map.groupBy(certificates, certificate => {
    try { return new URL(certificate.origin).origin; } catch { return certificate.origin; }
  });
  const contexts = new Map();
  for (const [origin, entries] of origins) {
    const cert = entries.flatMap(entry => entry.cert ?? []);
    const key = entries.flatMap(entry => entry.key ? {pem:entry.key, passphrase:entry.passphrase} : []);
    const pfx = entries.flatMap(entry => entry.pfx ? {buf:entry.pfx, passphrase:entry.passphrase} : []);
    try { contexts.set(origin, createSecureContext({cert, key, pfx})); }
    catch (error) { throw Error('Failed to load client certificate: ' + tlsCertificateError(error), {cause:error}); }
  }
  return contexts;
}

/** The protocol names of a ClientHello, or undefined. RFC 8446 4.1.2, RFC 7301 3.1. */
export function offeredProtocols(record) {
  try {
    if (record[5] !== 1) return undefined;
    let at = 5 + 4 + 2 + 32;                 // Record, message, version, random.
    at += 1 + record.readUInt8(at);          // Session.
    at += 2 + record.readUInt16BE(at);       // Cipher suites.
    at += 1 + record.readUInt8(at);          // Compression.
    const end = at + 2 + record.readUInt16BE(at);
    if (end > record.length) return undefined;
    for (at += 2; at + 4 <= end; at += 4 + record.readUInt16BE(at + 2)) {
      if (record.readUInt16BE(at) !== 16) continue;
      const names = [];
      const last = at + 6 + record.readUInt16BE(at + 4);
      for (let next = at + 6; next < last; next += 1 + record[next])
        names.push(record.toString('latin1', next + 1, next + 1 + record.readUInt8(next)));
      // Browsers can add random reserved values, which are not valid names here.
      const known = names.filter(name => /^[\x21-\x7e]+$/.test(name));
      return known.length ? known : undefined;
    }
  } catch (error) {
    if (error.code !== 'ERR_OUT_OF_RANGE' && error.code !== 'ERR_BUFFER_OUT_OF_BOUNDS') throw error;
  }
  return undefined;
}

// Leave the first record in the socket for the TLS implementation.
async function peekClientHello(socket) {
  const header = await take(socket, 5);
  const body = await take(socket, header.readUInt16BE(3));
  const record = Buffer.concat([header, body]);
  socket.unshift(record);
  return record;
}

async function acceptBrowser(socket, protocol) {
  localContext ??= createLocalCertificate();
  const server = createTLSServer({...localContext, ALPNProtocols:[protocol]});
  const accepted = new Promise((resolve, reject) => {
    server.once('secureConnection', resolve);
    server.once('tlsClientError', reject);
    socket.once('close', () => reject(Error('Connection closed')));
  });
  server.emit('connection', socket);
  const client = await accepted;
  client.on('error', ignore);
  client.once('close', () => socket.destroy());
  return client;
}

function errorPage(error) {
  const text = ('Playwright client-certificate error: ' + error.message)
    .replace(/[&<>"']/g, char => '&#' + char.charCodeAt(0) + ';').replaceAll('\n', ' <br>');
  return Buffer.from(text);
}

// Tell the page what went wrong. `early` is what the browser has sent so far.
async function answerWithError(client, error, early) {
  const body = errorPage(error);
  const type = 'text/html; charset=utf-8';
  if (early.length) client.unshift(early);
  if (client.alpnProtocol === 'h2') {
    const session = performServerHandshake(client);
    session.on('error', () => client.destroy());
    session.on('stream', stream => {
      stream.on('error', ignore);
      stream.respond({':status':503, 'content-type':type, 'cache-control':'no-store'});
      // An early GOAWAY makes Linux WebKit discard the 503 as HTTP/2 NO_ERROR.
      stream.once('close', () => session.close());
      stream.end(body);
    });
    return;
  }
  // Without a request, the browser would drop the answer with the connection.
  await take(client, 1);
  client.resume();
  client.end(Buffer.concat([Buffer.from('HTTP/1.1 503 Service Unavailable\r\nContent-Type: ' + type +
    '\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ' + body.length + '\r\n\r\n'), body]));
}

// With TLS 1.3 a server rejects the certificate after our side of the
// handshake is complete. Until its first byte, an error page is still possible.
function relay(client, server) {
  let early = [], size = 0, answered = false, failed = false;
  const remember = chunk => {
    size += chunk.length;
    if (size > REPLAY_LIMIT) answerStarted();
    else early.push(chunk);
  };
  const answerStarted = () => {
    answered = true;
    early = [];
    client.off('data', remember);
  };
  client.on('data', remember);
  server.once('data', answerStarted);
  server.once('error', error => {
    if (answered || client.destroyed) return client.destroy();
    failed = true;
    client.off('data', remember);
    client.unpipe(server);
    server.unpipe(client); // Its end would close the client before the answer.
    client.pause();
    answerWithError(client, error, Buffer.concat(early)).catch(() => client.destroy());
  });
  server.once('close', () => { if (!failed) client.destroySoon(); });
  client.once('close', () => server.destroy());
  client.pipe(server);
  server.pipe(client);
}

export class ClientCertificateProxy {
  #server = createSocketServer(socket => this.#accept(socket));
  #sockets = new Set();
  #contexts;
  #proxy;
  #verify;

  /** `entries` are loaded certificates, `proxy` the normalized settings of the caller. */
  constructor({entries, proxy, ignoreHTTPSErrors = false}) {
    Object.defineProperty(this, 'entries', {value:entries});
    this.#contexts = certificateContexts(entries);
    this.#proxy = proxy;
    this.#verify = !ignoreHTTPSErrors;
  }

  async listen() {
    this.#server.listen(0, '127.0.0.1');
    await once(this.#server, 'listening');
    this.#server.unref();
    return this;
  }

  /** Proxy settings for the browser. Chromium must not connect to loopback hosts on its own. */
  settings(engine) {
    const port = this.#server.address().port;
    return {server:'socks5://127.0.0.1:' + port, host:'127.0.0.1', port,
      ...(engine === 'chromium' ? {bypass:'<-loopback>'} : {})};
  }

  close() {
    if (this.#server.listening) this.#server.close();
    for (const socket of this.#sockets) socket.destroy();
  }

  async #accept(browser) {
    const abort = new AbortController();
    this.#sockets.add(browser);
    browser.on('error', ignore);
    browser.once('close', () => {
      this.#sockets.delete(browser);
      abort.abort();
    });
    try {
      const destination = await this.#handshake(browser);
      if (!destination) return browser.end();
      const {host, port} = destination;
      let target;
      try {
        // Playwright's name for the local host, for browsers that treat it specially.
        const address = host === 'local.playwright' || /(^|\.)localhost\.?$/i.test(host) ? 'localhost' : host;
        target = await connectThrough(this.#proxy, address, port, abort.signal);
      } catch (error) {
        const code = {ECONNREFUSED:5, ENETUNREACH:3, EHOSTUNREACH:4, ENOTFOUND:4}[error.code] ?? 1;
        return browser.end(Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
      target.on('error', ignore);
      browser.once('close', () => target.destroy());
      if (browser.destroyed) return target.destroy();
      browser.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
      await this.#forward(browser, target, host, port);
    } catch { browser.destroy(); }
  }

  // RFC 1928, without authentication and only for CONNECT.
  async #handshake(browser) {
    const [version, count] = await take(browser, 2);
    if (version !== 5) return undefined;
    const open = count > 0 && (await take(browser, count)).includes(0);
    browser.write(Buffer.from([5, open ? 0 : 255]));
    if (!open) return undefined;
    const [, command, , type] = await take(browser, 4);
    let host;
    if (type === 1) host = [...await take(browser, 4)].join('.');
    else if (type === 3) host = (await take(browser, (await take(browser, 1))[0])).toString('latin1');
    else if (type === 4) host = new URL('http://[' + (await take(browser, 16)).toString('hex').match(/.{4}/g).join(':') + ']').hostname.slice(1, -1);
    const port = host && (await take(browser, 2)).readUInt16BE();
    if (command === 1 && host) return {host, port};
    browser.write(Buffer.from([5, command === 1 ? 8 : 7, 0, 1, 0, 0, 0, 0, 0, 0]));
    return undefined;
  }

  async #forward(browser, target, host, port) {
    const first = await take(browser, 1);
    browser.unshift(first);
    if (first[0] !== TLS_HANDSHAKE) {
      target.once('close', () => browser.destroySoon());
      browser.pipe(target);
      target.pipe(browser);
      return;
    }
    const server = connectTLS({
      socket:target, host, servername:isIP(host) ? undefined : host,
      rejectUnauthorized:this.#verify,
      ALPNProtocols:offeredProtocols(await peekClientHello(browser)) ?? ['http/1.1'],
      secureContext:this.#contexts.get(originOf(host, port)),
    });
    server.once('close', () => target.destroy());
    let failure;
    try { await once(server, 'secureConnect'); }
    catch (error) { failure = error; }
    server.on('error', error => { failure ??= error; });
    if (failure) {
      server.destroy();
      return answerWithError(await acceptBrowser(browser, 'http/1.1'), failure, Buffer.alloc(0));
    }
    const client = await acceptBrowser(browser, server.alpnProtocol || 'http/1.1');
    // The server can also give up while the browser completes its handshake.
    if (failure) return answerWithError(client, failure, Buffer.alloc(0));
    if (server.destroyed) return client.destroy();
    relay(client, server);
  }
}

/** Returns undefined unless the options contain certificates. The caller closes the proxy. */
export async function openCertificateProxy(options = {}, browserProxy) {
  const entries = loadClientCertificates(options.clientCertificates);
  if (!entries.length) return undefined;
  const proxy = normalizeProxySettings(options.proxy) ?? browserProxy;
  return new ClientCertificateProxy({entries, proxy, ignoreHTTPSErrors:options.ignoreHTTPSErrors === true}).listen();
}
