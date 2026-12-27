import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { createCredentials } from '../credentials.js';
import * as engines from '../index.js';
import { installStorage } from '../storage.js';

// The methods of a context which createCredentials() uses.
function fakeContext() {
  const context = {bindings:new Map(), scripts:[], installs:0, isClosed:() => false, pages:() => [],
    exposeBinding:async (name, callback) => { context.installs++; context.bindings.set(name, callback); },
    addInitScript:async script => { context.scripts.push(script); },
    newPage:async () => 'page'};
  installStorage(context, async () => '');
  context.credentials = createCredentials(context);
  return context;
}

test('signCount outside of 32 bits or not an integer is rejected', async () => {
  const {credentials} = fakeContext();
  for (const signCount of [-1, 4294967296, 1.5, NaN, '1']) {
    await assert.rejects(credentials.create('example.com', {signCount}),
      {name:'RangeError', message:'signCount must be between 0 and 4294967295, got ' + signCount});
  }
  assert.deepEqual(await credentials.get(), []);
  assert.equal((await credentials.create('example.com', {signCount:4294967295})).signCount, 4294967295);
});

test('install() is explicit, runs once and is not repeated by wiring twice', async () => {
  const context = fakeContext();
  await context.credentials.create('example.com');
  await context.newPage();
  assert.equal(context.installs, 0);
  assert.equal(createCredentials(context), context.credentials);
  await Promise.all([context.credentials.install(), context.credentials.install()]);
  assert.equal(context.installs, 1);
  assert.equal(context.scripts.length, 1);
});

test('the authenticator registers and asserts with verifiable signatures', async () => {
  const context = fakeContext();
  await context.credentials.install();
  const call = message => context.bindings.get('__pwWebAuthnBinding')({}, message);
  const origin = 'https://example.com', challenge = 'Y2hhbGxlbmdl';
  const registration = {type:'create', origin, challenge, userHandle:'dXNlcg', excludeCredentials:[], residentKey:'discouraged'};
  const created = await call(registration);
  assert.equal(created.ok, true);
  assert.equal((await call({...registration, excludeCredentials:[{id:created.id}]})).name, 'InvalidStateError');

  const assertion = {type:'get', origin, challenge, allowCredentials:[]};
  // Not resident, so only reachable by its id.
  assert.equal((await call(assertion)).name, 'NotAllowedError');
  const [first, second] = await Promise.all([1, 2].map(() => call({...assertion, allowCredentials:[{id:created.id}]})));
  const [record] = await context.credentials.get({id:created.id});
  assert.equal(record.signCount, 2);
  for (const [result, count] of [[first, 1], [second, 2]]) {
    const data = Buffer.from(result.authenticatorData, 'base64url');
    assert.equal(data.readUInt32BE(33), count);
    const signed = Buffer.concat([data, createHash('sha256').update(Buffer.from(result.clientDataJSON, 'base64url')).digest()]);
    const key = createPublicKey({key:Buffer.from(record.publicKey, 'base64url'), format:'der', type:'spki'});
    assert.ok(verify('sha256', signed, key, Buffer.from(result.signature, 'base64url')));
  }
  await context.credentials.delete(created.id);
  assert.equal((await call({...assertion, allowCredentials:[{id:created.id}]})).name, 'NotAllowedError');
});

const assertCount = page => page.evaluate(async () => {
  const got = await navigator.credentials.get({publicKey:{challenge:new Uint8Array(32), rpId:'localhost'}});
  return new DataView(got.response.authenticatorData).getUint32(33);
});

for (const engine of ['chromium', 'firefox', 'webkit']) {
  test(engine + ' signs in with a passkey of a page and of a storage state', {skip:!process.env[engine.toUpperCase()], timeout:30000}, async t => {
    const server = createServer((req, res) => res.writeHead(200, {'content-type':'text/html'}).end('<title>passkey</title>'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await engines[engine].launch();
    t.after(() => browser.close());
    const open = async () => {
      const context = await browser.newContext();
      context.credentials = createCredentials(context);
      return context;
    };
    const url = 'http://localhost:' + server.address().port;

    const context = await open();
    const page = await context.newPage();
    await page.goto(url);
    // Installing also covers the document which is already loaded.
    await context.credentials.install();
    const id = await page.evaluate(async () => (await navigator.credentials.create({publicKey:{
      challenge:new Uint8Array(32), rp:{name:'Test'}, user:{id:new Uint8Array([1]), name:'u', displayName:'U'},
      pubKeyCredParams:[{type:'public-key', alg:-7}], authenticatorSelection:{residentKey:'required'}}})).id);
    assert.equal(await assertCount(page), 1);
    const state = await context.storageState({credentials:true});
    assert.equal(state.credentials[0].id, id);

    const restored = await open();
    await restored.setStorageState(state);
    const second = await restored.newPage();
    await second.goto(url);
    assert.equal(await assertCount(second), 2);
  });
}
