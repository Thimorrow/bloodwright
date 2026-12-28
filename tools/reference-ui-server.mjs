// Two-origin HTTP + RFC 6455 WebSocket server for inline UI mode.
// Each server listens on 127.0.0.1:0 under its own random 32-hex path prefix.
// The UI origin never serves project files; the trace origin serves them only
// with Content-Security-Policy: sandbox and rejects iframe navigations.
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((done, fail) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > 16 << 20) { req.destroy(); fail(Error('Body too large')); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        done(text ? JSON.parse(text) : {});
      } catch (error) { fail(error); }
    });
    req.on('error', fail);
  });
}

function resolveAllowedFile(requested, allowedRoots) {
  if (!requested) return null;
  let target;
  try {
    const candidate = resolve(requested);
    const stat = lstatSync(candidate, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    target = realpathSync(candidate);
  } catch {
    return null;
  }
  for (const root of allowedRoots) {
    let realRoot;
    try { realRoot = realpathSync(root); } catch { continue; }
    if (target === realRoot || target.startsWith(realRoot + sep)) return target;
  }
  return null;
}

function listen(server) {
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', fail);
      done(server.address().port);
    });
  });
}

export async function startUIServers({
  useWeb = false,
  allowedRoots = [],
  renderUI,
  renderTraceViewer,
  handlers = {},
}) {
  const uiPrefix = randomBytes(16).toString('hex');
  const tracePrefix = randomBytes(16).toString('hex');
  const sockets = new Set();

  let uiOrigin = '';
  let traceOrigin = '';

  const uiServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', uiOrigin || 'http://127.0.0.1');
      const path = url.pathname;
      if (path === '/') {
        if (useWeb) {
          res.writeHead(302, { location: `./${uiPrefix}/trace/uiMode.html${url.search}` });
          res.end();
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
        return;
      }
      if (path === `/${uiPrefix}/trace/file`) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (path === `/${uiPrefix}/trace/uiMode.html`) {
        const reqOrigin = req.headers.host && /^(?:127\.0\.0\.1|localhost):\d+$/.test(req.headers.host)
          ? `http://${req.headers.host}`
          : uiOrigin;
        const traceViewerUrl = reqOrigin === uiOrigin
          ? `${traceOrigin}/${tracePrefix}/trace/uiModeTrace.html`
          : `${traceOrigin}/${tracePrefix}/trace/uiModeTrace.html?parentOrigin=${encodeURIComponent(reqOrigin)}`;
        const html = renderUI({
          uiOrigin: reqOrigin,
          traceOrigin,
          uiPrefix,
          traceViewerUrl,
          wsPath: `/${uiPrefix}/ws`,
        });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      const apiBase = `/${uiPrefix}`;
      if (path === `${apiBase}/list` || path === `${apiBase}/trace/list`) {
        const data = await handlers.list?.({ changed: url.searchParams.has('changed') });
        return sendJson(res, 200, data ?? {});
      }
      if (path === `${apiBase}/progress` || path === `${apiBase}/trace/progress`) {
        const data = await handlers.progress?.();
        return sendJson(res, 200, data ?? {});
      }
      if ((path === `${apiBase}/stop` || path === `${apiBase}/trace/stop`) && req.method === 'POST') {
        const data = await handlers.stop?.();
        return sendJson(res, 200, data ?? {});
      }
      if ((path === `${apiBase}/run` || path === `${apiBase}/trace/run`) && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await handlers.run?.(body);
        if (result?.status === 409) return sendJson(res, 409, result.body ?? { error: 'Already running' });
        return sendJson(res, 200, result ?? {});
      }
      if (path === `${apiBase}/trace-data` || path === `${apiBase}/trace/trace-data`) {
        const id = url.searchParams.get('id') || '';
        const data = await handlers.traceData?.(id);
        if (!data) return sendJson(res, 404, { error: 'Trace not found' });
        return sendJson(res, 200, data);
      }
      res.writeHead(404);
      res.end('Not found');
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(String(error?.message || error));
      }
    }
  });

  uiServer.on('upgrade', (req, socket) => {
    const url = new URL(req.url || '/', uiOrigin);
    const origin = req.headers.origin;
    const key = req.headers['sec-websocket-key'];
    const isWsPath = url.pathname === `/${uiPrefix}/ws`;
    const hostOrigin = req.headers.host ? `http://${req.headers.host}` : '';
    const originAllowed = origin && (origin === uiOrigin || (hostOrigin && origin === hostOrigin));
    if (!isWsPath || !originAllowed || !key || typeof key !== 'string') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    let closed = false;
    let buf = Buffer.alloc(0);
    const close = () => {
      if (closed) return;
      closed = true;
      sockets.delete(socket);
      try { socket.end(encodeWsFrame(Buffer.alloc(0), 0x8)); } catch {}
      socket.destroy();
    };
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const total = offset + (masked ? 4 : 0) + len;
        if (buf.length < total) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + (masked ? 4 : 0), total));
        buf = buf.subarray(total);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        if (opcode === 0x8) { close(); return; }
        if (opcode === 0x9) { try { socket.write(encodeWsFrame(payload, 0xa)); } catch {} }
      }
    });
    socket.on('error', () => { sockets.delete(socket); });
    socket.on('close', () => { sockets.delete(socket); });
  });

  const traceServer = createServer((req, res) => {
    const url = new URL(req.url || '/', traceOrigin || 'http://127.0.0.1');
    const path = url.pathname;
    if (path === `/${tracePrefix}/trace/uiModeTrace.html`) {
      const requestedParent = url.searchParams.get('parentOrigin') || '';
      const validParent = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(requestedParent)
        ? requestedParent
        : uiOrigin;
      const html = renderTraceViewer({ uiOrigin: validParent, traceOrigin });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (path === `/${tracePrefix}/trace/file`) {
      if (req.headers['sec-fetch-dest'] === 'iframe') {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const target = resolveAllowedFile(url.searchParams.get('path'), allowedRoots);
      if (!target) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const content = readFileSync(target);
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-security-policy': 'sandbox',
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      res.end(content);
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  const [uiPort, tracePort] = await Promise.all([listen(uiServer), listen(traceServer)]);
  uiOrigin = `http://127.0.0.1:${uiPort}`;
  traceOrigin = `http://127.0.0.1:${tracePort}`;

  function broadcast(message) {
    const frame = encodeWsFrame(JSON.stringify(message));
    for (const socket of [...sockets]) {
      try { socket.write(frame); } catch { sockets.delete(socket); socket.destroy(); }
    }
  }

  async function close() {
    for (const socket of [...sockets]) {
      sockets.delete(socket);
      try { socket.end(encodeWsFrame(Buffer.alloc(0), 0x8)); } catch {}
      socket.destroy();
    }
    await Promise.all([
      new Promise(done => uiServer.close(done)),
      new Promise(done => traceServer.close(done)),
    ]);
  }

  return {
    uiOrigin,
    traceOrigin,
    uiPrefix,
    tracePrefix,
    uiUrl: `${uiOrigin}/${uiPrefix}/trace/uiMode.html`,
    traceViewerUrl: `${traceOrigin}/${tracePrefix}/trace/uiModeTrace.html`,
    wsUrl: `ws://127.0.0.1:${uiPort}/${uiPrefix}/ws`,
    broadcast,
    close,
  };
}
