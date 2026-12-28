import { pipeline } from 'node:stream/promises';
import { ZipFile } from './reference-zip.mjs';
import { cpSync, statSync, copyFileSync, readdirSync, createWriteStream } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { utils } from './reference-trace-parser.mjs';

async function stageTrace(trace, cwd, dir, name = 'trace.zip') {
  if (!trace) return;
  if (/^https?:/.test(trace)) {
    const url = new URL(trace);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Expected local trace');
    return url.href;
  }
  const path = resolve(cwd ?? process.cwd(),trace);
  const target = join(dir,name);
  if (statSync(path).isFile()) {
    copyFileSync(path,target);
    return name;
  }
  // An empty directory opens the drop target. Only package trace resources,
  // never unrelated files from a test's output directory.
  if (!readdirSync(path).some(name => name.endsWith('.trace'))) return;
  const zip = new ZipFile();
  for (const entry of readdirSync(path,{recursive:true,withFileTypes:true})) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath,entry.name);
    const name = relative(path,file);
    if (/^(?:[^/]+\.(?:trace|stacks|network)|(?:resources|src)\/[^/]+)$/.test(name)) zip.addFile(file,name);
  }
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(target));
  return name;
}


// Serve only the assets and the selected local trace in a disposable directory.
const {values, positionals} = parseArgs({options:{stdin:{type:'boolean'}, host:{type:'string'}, port:{type:'string'}}, allowPositionals:true});
const host = values.host ?? '127.0.0.1';
const port = Number(values.port ?? 0);
if (!['localhost', '127.0.0.1'].includes(host) || !Number.isInteger(port) || port < 0 || port > 65535 ||
    positionals.length > 1) throw Error('Expected one trace and a loopback viewer address');
const dir = mkdtempSync(join(tmpdir(), 'blood-viewer-'));
process.on('exit', () => rmSync(dir, {recursive:true, force:true}));
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => process.exit(0));
cpSync(new URL('../bench/node_modules/playwright-core/lib/vite/traceViewer/', import.meta.url), dir, {recursive:true});
const archive = await stageTrace(positionals[0], process.cwd(), dir);
const server = new utils.HttpServer({staticRoot:dir, useRandomPathPrefix:true});
server.routePrefix('/trace/', (request, response) => {
  const name = new URL(request.url, 'http://localhost').pathname.slice('/trace/'.length);
  return server.serveFile(request, response, join(dir, name));
});
const clients = new Set();
let current;
if (values.stdin) {
  server.createWebSocket(() => ({
    onconnect() {},
    onclose() { clients.delete(this); },
    async dispatch(method) {
      if (method !== 'initialize') throw Error('Unsupported viewer command');
      clients.add(this);
      if (current) this.sendEvent('loadTraceRequested', {traceUrl:current});
    },
  }));
}
await server.start({host, preferredPort:port});
const url = server.urlPrefix('precise') + '/trace/';
const page = new URL('index.html', url);
page.searchParams.set('isUnderTest', 'true');
if (archive) page.searchParams.set('trace', new URL(archive, url).href);
if (values.stdin) {
  page.searchParams.set('isServer', 'true');
  let sequence = 0;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async chunk => {
    const trace = chunk.trim();
    if (!trace) return;
    const id = ++sequence;
    const file = await stageTrace(trace, process.cwd(), dir, 'trace-' + id + '.zip');
    if (!file || id !== sequence) return;
    current = new URL(file, url).href;
    for (const client of clients) client.sendEvent('loadTraceRequested', {traceUrl:current});
  });
  process.stdin.once('end', () => process.exit(0));
}
console.log('Listening on ' + page.href);
