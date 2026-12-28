// Synthetic check of APIRequestContext.tracing HAR recording. A stand-in driver
// performs plain HTTP against a local server, so no Blood build is needed.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '../client/api.js';
import { ZipArchive } from '../client/har-zip.js';

const driver = `#!${process.execPath}
const http = require('node:http');
let baseURL;
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, payload} = JSON.parse(line);
  const reply = value => process.stdout.write(JSON.stringify({id, ok:true, value}) + '\\n');
  if (method === 'newContext') { baseURL = JSON.parse(payload).baseURL; return reply('c'); }
  if (method === 'storageState') return reply({cookies:[], origins:[]});
  if (method !== 'fetch') return reply(null);
  const options = JSON.parse(payload);
  options.url = new URL(options.url, baseURL).href;
  const headers = Object.fromEntries(options.headers.map(h => [h.name, h.value]));
  const sent = http.request(options.url, {method:options.method, headers}, response => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk)).on('end', () => reply({url:options.url, status:response.statusCode,
      statusText:response.statusMessage, bodyBase64:Buffer.concat(chunks).toString('base64'),
      headers:Object.entries(response.headers).flatMap(([name, v]) => [v].flat().map(value => ({name, value}))),
      timing:{startTime:Date.now(), domainLookupStart:0, domainLookupEnd:0, connectStart:0, secureConnectionStart:-1,
        connectEnd:1, requestStart:1, responseStart:2, responseEnd:3},
      serverAddr:{ipAddress:'127.0.0.1', port:Number(new URL(options.url).port)}}));
  });
  sent.end(Buffer.from(options.bodyBase64, 'base64'));
});
`;

const server = createServer((req, res) => {
  if (req.url === '/redirect') return res.writeHead(302, {location:'/json'}).end();
  if (req.url === '/cookie') res.setHeader('set-cookie', 'name=value; Expires=Tue, 01 Jan 2030 00:00:00 GMT');
  if (req.url === '/missing') res.statusCode = 404;
  res.setHeader('content-type', 'application/json');
  res.end('{"foo": "bar"}\n');
});
const dir = await mkdtemp(join(tmpdir(), 'api-har-'));
try {
  const driverPath = join(dir, 'driver.cjs');
  await writeFile(driverPath, driver);
  await chmod(driverPath, 0o700);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = await request.newContext({driverPath, baseURL:base});
  const read = async path => JSON.parse(await readFile(path)).log.entries;

  await assert.rejects(api.tracing.stopHar(), /not been started/);
  const full = join(dir, 'full.har');
  const first = await api.tracing.startHar(full);
  await api.post('/redirect', {headers:{cookie:'token=abc=xyz; nameless'}, data:{foo:'bar'}});
  await api.get('/cookie');
  await api.post('/json', {headers:{'Content-Type':'application/json'}, data:Buffer.from('{"a":1}')});
  await assert.rejects(api.get('/missing', {failOnStatusCode:true}), /404 Not Found\nResponse text/);
  await assert.rejects(api.get('/redirect', {maxRedirects:0, failOnStatusCode:true}).then(r => { assert.equal(r.status(), 302); throw Error('kept'); }), /kept/);
  await api.tracing.stopHar();
  const [redirect, followed, cookie, post, missing, kept] = await read(full);
  assert.deepEqual(redirect.request.cookies, [{name:'token', value:'abc=xyz'}, {name:'', value:'nameless'}]);
  assert.equal(redirect.request.bodySize, 13);
  assert.equal(redirect.response.bodySize, -1);
  assert.equal(redirect.response.content.size, -1);
  assert.deepEqual([followed.request.method, followed.request.url], ['GET', base + '/json']);
  assert.equal(followed.response.content.size, 15);
  assert.equal(followed.response.bodySize, 15);
  assert.equal(followed.response.content.text, '{"foo": "bar"}\n');
  assert.ok(followed.time > 0 && followed._serverPort === server.address().port);
  assert.equal(new Date(cookie.response.cookies[0].expires).getUTCFullYear(), 2030);
  assert.equal(post.request.postData.mimeType, 'application/json');
  assert.equal(missing.response.status, 404);
  assert.equal(kept.response.status, 302);

  const minimal = join(dir, 'minimal.har');
  await api.tracing.startHar(minimal, {mode:'minimal', urlFilter:'**/json'});
  await first.dispose(); // A stale handle must not stop the next recording.
  await api.get('/cookie');
  await api.post('/json', {headers:{cookie:'a=b'}, data:{foo:'bar'}});
  await api.tracing.stopHar();
  const [only, ...rest] = await read(minimal);
  assert.equal(rest.length, 0);
  assert.deepEqual(only.timings, {send:-1, wait:-1, receive:-1});
  assert.deepEqual([only.request.cookies, only.request.bodySize, only.response.bodySize, only._serverPort], [[], -1, -1, undefined]);

  const zipped = join(dir, 'api.har.zip');
  await api.tracing.startHar(zipped, {content:'attach'});
  await api.get('/json');
  await api.tracing.stopHar();
  const archive = await ZipArchive.open(zipped);
  const [entry] = JSON.parse(await archive.read('har.har', 1e6)).log.entries;
  assert.equal((await archive.read(entry.response.content._file, 1e6)).toString(), '{"foo": "bar"}\n');
  await api.dispose();
  console.log('api-har: ok');
} finally {
  server.close();
  await rm(dir, {recursive:true, force:true});
}
