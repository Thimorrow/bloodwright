// Read the archive with an independent ZIP implementation, including CRC
// verification. Everything stays on loopback or in a temporary directory.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
// Verification only. The driver and client never load the reference implementation.
const {tools, iso} = createRequire(import.meta.url)('../bench/node_modules/playwright-core/lib/coreBundle.js');
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as engines from '../client/index.js';

const temp = await mkdtemp(join(tmpdir(), 'blood-trace-'));
const server = createServer((_,response) => {
  response.writeHead(200, {'Content-Type':'text/html'});
  response.end('<input><button onclick="this.textContent=123">Run</button>');
}).listen(0,'127.0.0.1');
await once(server,'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/';
try {
  for (const engine of ['chromium','firefox','webkit']) {
    if (!process.env[engine.toUpperCase()]) continue;
    const browser = await engines[engine].launch();
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      const path = join(temp,engine + '.zip');
      await ctx.tracing.start({title:'grouped test',screenshots:true,snapshots:true});
      await ctx.tracing.group('form');
      await page.goto(url);
      await page.fill('input','private-input-value');
      await page.getByRole('button').click();
      assert.equal(await page.textContent('button'),'123');
      await ctx.tracing.groupEnd();
      await ctx.tracing.stop({path});
      const result = JSON.parse(execFileSync('python3',['-c', [
        'import json, sys, zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as z:',
        ' assert z.testzip() is None',
        ' actions = [json.loads(line) for line in z.read("trace.trace").splitlines()]',
        ' network = [json.loads(line) for line in z.read("trace.network").splitlines()]',
        ' print(json.dumps({"actions":actions,"network":network,"names":z.namelist()}))',
      ].join('\n'),path],{encoding:'utf8'}));
      const before = result.actions.filter(a => a.type === 'before');
      const after = result.actions.filter(a => a.type === 'after');
      assert.deepEqual(before.map(x=>x.callId).sort(), after.map(x=>x.callId).sort());
      assert.ok(before.some(a=>a.method === 'click'));
      assert.ok(before.some(a=>a.method === 'fill'));
      assert.ok(!JSON.stringify(result.actions).includes('private-input-value'));
      const frames = result.actions.filter(a => a.type === 'screencast-frame');
      assert.ok(frames.length > 0);
      for (const frame of frames) {
        assert.ok(result.names.includes(frame.file));
        assert.ok(frame.width > 0 && frame.height > 0);
      }
      assert.equal(result.actions[0].browserName,engine);
      const dir = path + '.unpacked';
      await tools.extractTrace(path, dir);
      const loader = new iso.TraceLoader();
      await loader.load(new tools.DirTraceLoaderBackend(dir));
      const model = new iso.TraceModel(dir, loader.contextEntries);
      assert.equal(loader.contextEntries.length, 1);
      assert.equal(loader.contextEntries[0].browserName, engine);
      assert.ok(model.actions.some(action => action.method === 'click'));
      assert.ok(loader.contextEntries[0].pages.some(p => p.screencastFrames.length >= 1));
      console.log(engine, 'trace actions', before.length, 'network responses', result.network.length, 'resources', result.names.length-2);
      assert.ok(result.network.some(r => r.snapshot.request.url === url));
    } finally { await browser.close(); }
  }
} finally {
  server.close();
  await rm(temp,{recursive:true,force:true});
}
