// Loopback-only viewer for trusted local archives. HTTP never selects a file.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { parseTraceZip } from './reference-ui-trace.mjs';
import { standaloneTraceHTML } from './reference-ui-page.mjs';

export async function serveTrace({host='127.0.0.1', port=0, file}) {
  if (!['localhost','127.0.0.1'].includes(host) || !Number.isInteger(port) || port<0 || port>65535)
    throw Error('Expected a loopback trace viewer address');
  const route = '/' + randomUUID();
  const data = file && !(await stat(file)).isDirectory() ? await parseTraceZip(file) : undefined;
  const html = standaloneTraceHTML(data);
  const server = createServer((req,res)=>{
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:'+server.address().port || req.url !== route)
      return res.writeHead(404).end();
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
      'Referrer-Policy':'no-referrer','X-Frame-Options':'DENY'}).end(html);
  });
  async function listen(number) {
    server.listen(number,'127.0.0.1');
    await once(server,'listening');
  }
  try { await listen(port); }
  catch (error) {
    if (error.code !== 'EADDRINUSE' || !port) throw error;
    await listen(0);
  }
  return {server,url:'http://127.0.0.1:'+server.address().port+route};
}

if (import.meta.main) {
  const {parseArgs} = await import('node:util');
  const {values,positionals} = parseArgs({options:{host:{type:'string'},port:{type:'string'}},allowPositionals:true});
  if (positionals.length>1) throw Error('Only one archive is supported');
  const {url} = await serveTrace({host:values.host,port:Number(values.port??0),file:positionals[0]});
  console.log('Listening on '+url);
}
