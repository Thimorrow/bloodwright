// Occupy only the IPv6 half of the first ephemeral port. The fixture
// must choose another pair and release the abandoned IPv4 listener.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Server, createServer } from 'node:net';
import { createServers } from './reference-server.mjs';

const occupied = createServer();
occupied.listen({host:'::1', port:0, ipv6Only:true});
await once(occupied, 'listening');
const listen = Server.prototype.listen;
let abandoned;
let fixture;
try {
  Server.prototype.listen = function(...args) {
    if (!abandoned && args[0]?.host === '::1') {
      abandoned = args[0].port;
      args[0] = {...args[0], port:occupied.address().port};
    }
    return listen.apply(this, args);
  };
  fixture = await createServers();
  assert.ok(abandoned);
  assert.notEqual(fixture.server.PORT, fixture.httpsServer.PORT);
  for (const host of ['127.0.0.1','[::1]']) {
    const response = await fetch('http://' + host + ':' + fixture.server.PORT + '/empty.html');
    assert.equal(response.status, 200);
    await response.text();
  }
  if (![fixture.server.PORT,fixture.httpsServer.PORT].includes(abandoned)) {
    const check = createServer();
    check.listen(abandoned, '127.0.0.1');
    await once(check, 'listening');
    await new Promise(resolve => check.close(resolve));
  }
} finally {
  Server.prototype.listen = listen;
  await fixture?.stop();
  await new Promise(resolve => occupied.close(resolve));
}
