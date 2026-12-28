import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { listSessions, readSession, request } from './registry.js';
import { exportAnnotations } from './annotations.js';

const assets = new Map(['annotation.html', 'annotation-ui.js'].map(name =>
  ['/' + name, readFileSync(new URL(name, import.meta.url))]));

export function annotationServer(workspace, initialSession, capture) {
  let pending;
  function collect(session, signal) {
    signal.throwIfAborted();
    if (pending) throw Error('Already annotating');
    return new Promise(resolve => {
      const finish = collection => {
        signal.removeEventListener('abort', cancel);
        pending = undefined;
        resolve(collection);
      };
      const cancel = () => finish();
      pending = {id:randomUUID(), session, finish};
      signal.addEventListener('abort', cancel, {once:true});
    });
  }

  async function start(socket, session) {
    const controller = new AbortController();
    socket.once('close', () => controller.abort());
    try {
      const collection = await collect(session, controller.signal);
      if (!socket.destroyed) socket.end(JSON.stringify({collection}) + '\n');
    } catch (error) { socket.end(JSON.stringify({error:error.message}) + '\n'); }
  }

  async function serve(req, res) {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'self'; img-src data:; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    const path = req.url === '/' ? '/annotation.html' : req.url;
    if (req.method === 'GET' && assets.has(path))
      return res.writeHead(200, {'content-type':path.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8'}).end(assets.get(path));
    if (req.method !== 'POST' || req.headers.origin !== 'http://' + req.headers.host ||
        req.headers['content-type'] !== 'application/json') return res.writeHead(403).end();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) return res.writeHead(413).end('Collection exceeds 64 MiB');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const json = body => res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(body));
    if (path === '/state') return json({initialSession, sessions:capture ? [initialSession] : listSessions(workspace).map(s => s.config.name),
      job:pending && {id:pending.id, session:pending.session}});
    if (path === '/capture') {
      if (capture) {
        if (!pending || data.session !== initialSession) return res.writeHead(409).end();
        return json(await capture());
      }
      if (!listSessions(workspace).some(s => s.config.name === data.session)) throw Error('Session unavailable');
      const entry = readSession(workspace, data.session);
      if (!entry) throw Error('Session unavailable');
      const message = data.tab ? {method:'dashboard', action:'capture', tab:data.tab} : {method:'annotationCapture'};
      return json(await request(entry, message));
    }
    if (path === '/export') {
      const bytes = await exportAnnotations(data, true);
      return res.writeHead(200, {'content-type':'application/zip'}).end(bytes);
    }
    if (path === '/finish' && pending && pending.id === data.id) {
      pending.finish(data.collection);
      return json({});
    }
    res.writeHead(409).end('Annotation request ended');
  }
  return {start, collect, serve, active:() => !!pending};
}
