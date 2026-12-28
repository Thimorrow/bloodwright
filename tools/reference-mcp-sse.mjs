// Some specs leave a connected EventSource behind. Stop its automatic
// reconnection loop when the fixture tears down the local server.
import { SSEClientTransport as Transport } from './reference-deps/node_modules/@modelcontextprotocol/sdk/dist/esm/client/sse.js';
import { test } from './reference-mcp.mjs';

const active = new Set();
export class SSEClientTransport extends Transport {
  async start() {
    active.add(this);
    return super.start();
  }
  async close() {
    active.delete(this);
    return super.close();
  }
}

test.afterEach(async () => {
  await Promise.all([...active].map(transport => transport.close()));
});
