import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestTrace } from '../api-har.js';
import { installHar } from '../har.js';
import { checkRecordHar } from '../har-recorder.js';
import { ZipArchive, ZipWriter } from '../har-zip.js';

test('API trace cookies prefer valid Max-Age over Expires in either order', async t => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const expires = 'Expires=Wed, 01 Jan 2031 00:00:00 GMT';
  const headers = [`Max-Age=0; ${expires}`, `${expires}; Max-Age=60`, `Max-Age=60; ${expires}`,
    `${expires}; Max-Age=1.5`, `Max-Age=; ${expires}`]
    .map((attrs, i) => ({name:'Set-Cookie', value:`c${i}=1; ${attrs}`}));
  const trace = new RequestTrace('test', 'cookies', '1.0');
  const worker = {send:async method => method === 'storageState' ? {cookies:[]} : {status:200, headers}};
  await trace._recording.fetch({worker, defaults:{extraHTTPHeaders:[]}, decode:async () => {},
    payload:{method:'GET', url:'https://example.test/', headers:[], params:[]}});
  const [entry] = trace._recording.contents().entries;
  assert.deepEqual(entry.response.cookies.map(cookie => cookie.expires), [
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z',
    '2031-01-01T00:00:00.000Z', '2031-01-01T00:00:00.000Z',
  ]);
});

async function directory(t) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'blood-har-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return dir;
}

async function zip(files) {
  const writer = new ZipWriter();
  for (const [name, body] of Object.entries(files)) await writer.add(name, Buffer.from(body));
  return Buffer.concat([...writer.output()]);
}

function entry(url, content, {method = 'GET', status = 200, headers = [], request = {}} = {}) {
  return {request:{method, url, headers:[], ...request}, response:{status, headers, content}};
}

// The router needs only this part of a page.
async function router(path, options) {
  let handler;
  const owner = {isClosed:() => false, route:async (pattern, fn) => { handler = fn; }};
  installHar(owner);
  await owner.routeFromHAR(path, options);
  return async ({url = 'http://a.test/', method = 'GET', headers = [], post = null, navigation = false} = {}) => {
    let action;
    const set = name => async value => { action = {name, value}; };
    await handler({
      request:() => ({url:() => url, method:() => method, headersArray:async () => headers, postDataBuffer:() => post, isNavigationRequest:() => navigation}),
      fulfill:set('fulfill'), abort:set('abort'), fallback:set('fallback'), _stall:set('stall'), _redirectNavigation:set('redirect'),
    });
    return action.name === 'fulfill' ? {...action.value, name:'fulfill', body:action.value.body.toString()} : action;
  };
}

async function harFile(dir, entries) {
  const path = join(dir, 'test.har');
  await writeFile(path, JSON.stringify({log:{entries}}));
  return path;
}

test('HAR lookup follows redirects, compares bodies and prefers matching headers', async t => {
  const dir = await directory(t);
  const post = (text, value, type) => entry('http://a.test/post', {text:value}, {method:'POST',
    request:{headers:[{name:'Content-Type', value:type ?? 'text/plain'}], postData:{text}}});
  const lookup = await router(await harFile(dir, [
    entry('http://a.test/old', {}, {status:302, headers:[{name:'Location', value:'/new'}]}),
    entry('http://a.test/new', {text:'bmV3', encoding:'base64'}, {headers:[
      {name:':status', value:'200'}, {name:'Set-Cookie', value:'a=1'}, {name:'set-cookie', value:'b=2'}]}),
    entry('http://a.test/submit', {}, {method:'POST', status:303, headers:[{name:'location', value:'/new'}]}),
    entry('http://a.test/loop', {}, {status:301, headers:[{name:'location', value:'/loop'}]}),
    post('one', '1'), post('two', '2'),
    post('--AAA\r\nbody\r\n--AAA--', 'multipart', 'multipart/form-data; boundary=AAA'),
    entry('http://a.test/lang', {text:'first'}),
    entry('http://a.test/lang', {text:'german'}, {request:{headers:[{name:'Accept-Language', value:'de'}]}}),
    entry('http://a.test/pending', {}, {status:-1}),
  ]));
  const warnings = [];
  const listen = warning => warnings.push(warning.message);
  process.on('warning', listen);
  t.after(() => process.off('warning', listen));

  assert.deepEqual(await lookup({url:'http://a.test/old', navigation:true}), {name:'redirect', value:'http://a.test/new'});
  const redirected = await lookup({url:'http://a.test/old'});
  assert.equal(redirected.body, 'new');
  assert.deepEqual({...redirected.headers}, {'set-cookie':'a=1\nb=2'});
  assert.equal((await lookup({url:'http://a.test/submit', method:'POST'})).body, 'new');
  assert.equal((await lookup({url:'http://a.test/post', method:'POST', post:Buffer.from('two')})).body, '2');
  assert.equal((await lookup({url:'http://a.test/post', method:'POST', post:Buffer.from('three')})).name, 'abort');
  assert.equal((await lookup({url:'http://a.test/post', method:'POST', post:Buffer.from('--B\r\nbody\r\n--B--'),
    headers:[{name:'content-type', value:'multipart/form-data; boundary=B'}]})).body, 'multipart');
  assert.equal((await lookup({url:'http://a.test/lang'})).body, 'first');
  assert.equal((await lookup({url:'http://a.test/lang', headers:[{name:'accept-language', value:'de'}]})).body, 'german');
  assert.equal((await lookup({url:'http://a.test/lang', method:'HEAD'})).name, 'abort');
  assert.equal((await lookup({url:'http://a.test/pending'})).name, 'stall');
  assert.equal((await lookup({url:'http://a.test/loop'})).name, 'abort');
  assert.equal((await lookup({url:'http://a.test/loop'})).name, 'abort');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warnings, ['HAR: Found redirect cycle for http://a.test/loop']);
});

test('HAR attachments cannot leave the directory of the recording', async t => {
  const root = await directory(t);
  const dir = join(root, 'har');
  await mkdir(join(dir, 'folder'), {recursive:true});
  await writeFile(join(root, 'secret.txt'), 'secret');
  await writeFile(join(dir, 'inside.txt'), 'inside');
  await symlink(join(root, 'secret.txt'), join(dir, 'link.txt'));
  await symlink(root, join(dir, 'up'));
  const files = {inside:'inside.txt', parent:'../secret.txt', absolute:join(root, 'secret.txt'), link:'link.txt', nested:'up/secret.txt', folder:'folder', self:'.'};
  const lookup = await router(await harFile(dir, Object.entries(files).map(([name, _file]) => entry('http://a.test/' + name, {_file}))), {notFound:'fallback'});
  assert.equal((await lookup({url:'http://a.test/inside'})).body, 'inside');
  for (const name of Object.keys(files).slice(1))
    assert.equal((await lookup({url:'http://a.test/' + name})).name, 'fallback', name);
});

test('HAR archives reject unsafe names, false sizes and damaged data', async t => {
  const dir = await directory(t);
  const path = join(dir, 'test.zip');
  const har = JSON.stringify({log:{entries:[entry('http://a.test/', {_file:'body.txt'}), entry('http://a.test/missing', {_file:'../body.txt'})]}});
  const good = await zip({'nested/Recording.HAR':har, 'body.txt':'from zip'});
  await writeFile(path, good);
  const lookup = await router(path);
  assert.equal((await lookup()).body, 'from zip');
  assert.equal((await lookup({url:'http://a.test/missing'})).name, 'abort');

  const patched = (from, to) => Buffer.from(good.toString('latin1').replaceAll(from, to), 'latin1');
  assert.throws(() => new ZipArchive(patched('body.txt', '../y.txt')), /invalid relative path: \.\.\/y\.txt/);
  assert.throws(() => new ZipArchive(patched('body.txt', '/ody.txt')), /absolute path/);
  assert.throws(() => new ZipArchive(patched('body.txt', 'a\\dy.txt')), /invalid characters/);
  assert.throws(() => new ZipArchive(good.subarray(0, -1)), /end of central directory/);
  assert.throws(() => new ZipArchive(Buffer.alloc(0)), /end of central directory/);

  // Both headers of a bomb can understate or honestly state its size.
  const bomb = await zip({'bomb':Buffer.alloc(8 * 1024 * 1024)});
  await assert.rejects(new ZipArchive(bomb).read('bomb', 1024), /exceeds 1024 bytes/);
  const central = bomb.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  bomb.writeUInt32LE(512, central + 24);
  await assert.rejects(new ZipArchive(bomb).read('bomb', 1024), {code:'ERR_BUFFER_TOO_LARGE'});
  const damaged = await zip({'x':'content'});
  damaged.writeUInt32LE(1, damaged.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2])) + 16);
  await assert.rejects(new ZipArchive(damaged).read('x', 1024), /Corrupt ZIP entry/);

  await writeFile(path, await zip({'readme.txt':'no recording'}));
  await assert.rejects(router(path), /does not have a \.har file/);
  await assert.rejects(router(join(dir, 'missing.har')), {code:'ENOENT'});
  await assert.rejects(router(path, {notFound:'continue'}), /notFound/);
});

test('large archive entries are written in chunks', async () => {
  const writer = new ZipWriter();
  const chunk = 'ä'.repeat(100000);
  await writer.addChunks('har.har', Array.from({length:50}, () => chunk));
  await writer.add('empty.txt', Buffer.alloc(0));
  const archive = new ZipArchive(Buffer.concat([...writer.output()]));
  assert.deepEqual(archive.names(), ['har.har', 'empty.txt']);
  assert.equal((await archive.read('har.har', 1e8)).toString(), chunk.repeat(50));
  assert.equal((await archive.read('empty.txt', 0)).length, 0);
});

test('recordHar derives its defaults from the path and validates options', () => {
  const settings = options => { const {content, mode} = checkRecordHar(options); return [content, mode]; };
  assert.deepEqual(settings({path:'a.har'}), ['embed', 'full']);
  assert.deepEqual(settings({path:'a.ZIP'}), ['attach', 'full']);
  assert.deepEqual(settings({path:'a.zip', omitContent:true, mode:'minimal'}), ['omit', 'minimal']);
  assert.deepEqual(settings({path:'a.har', omitContent:true, content:'attach'}), ['attach', 'full']);
  for (const bad of [null, {}, {path:''}, {path:'a', content:'x'}, {path:'a', mode:'x'}, {path:'a', urlFilter:1}])
    assert.throws(() => checkRecordHar(bad), TypeError);
});
