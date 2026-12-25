// The same agent task through both MCP servers. Refs come from each server's own
// snapshot. Text bytes are what the model would read; no tokenizer is applied.
// Sizes are not equivalent information: Blood lists controls and omits body text.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { strict as assert } from 'node:assert';

assert.ok(process.env.CHROMIUM, 'Set CHROMIUM');
const rounds = Number(process.argv[2] ?? 6), repeats = 6;
const debug = process.argv.includes('--print');
const server = createServer((_, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><meta charset=utf-8><link rel=icon href="data:,"><title>Tasks</title><h1>Tasks</h1>
    <form><label>Title <input></label><button>Add</button></form><h2>Empty</h2>
    <ul>${Array.from({ length: 60 }, (_, i) => `<li>Task ${i} <button>Done ${i}</button></li>`).join('')}</ul>
    <script>document.forms[0].onsubmit=e=>{e.preventDefault();document.querySelector('h2').textContent='Added '+e.target.elements[0].value}</script>`);
}).listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'http://127.0.0.1:' + server.address().port + '/';

const drivers = {
  blood: { command: ['./form-test'], env: { BLOOD_AGENT: 'mcp', BLOOD_ENGINE: 'chromium' } },
  playwright: { command: [process.execPath, 'bench/node_modules/playwright-core/cli.js', 'mcp', '--headless', '--isolated', '--sandbox', '--executable-path', process.env.CHROMIUM] },
};
// Playwright MCP waits 500 ms after each action by default so late updates reach
// the snapshot. Blood has no such wait. Measure Playwright without it as well.
drivers.playwright_no_settle = drivers.playwright;
const step = (actions, observe = 'delta') => ['browser_step', { actions, observe }];
const ref = (text, pattern) => { const m = text.match(pattern); assert.ok(m, 'No ref in ' + text.slice(0, 300)); return m[1]; };

async function session(name) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-bench-'));
  const { command: [file, ...args], env } = drivers[name];
  const extra = name === 'blood' ? [] : ['--output-dir', dir];
  if (name === 'playwright_no_settle') {
    writeFileSync(join(dir, 'config.json'), '{"timeouts":{"settle":0}}');
    extra.push('--config', join(dir, 'config.json'));
  }
  const started = performance.now();
  const proc = spawn(file, [...args, ...extra], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  createInterface({ input: proc.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const key = ++id, timer = setTimeout(() => reject(Error(name + ' ' + method + ' timed out')), 15000);
    waiting.set(key, m => { clearTimeout(timer); resolve(m); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
  });
  const out = { task: [], bytes: [], calls: 0 };
  let bytes = 0;
  const call = async ([tool, args]) => {
    const { result, error } = await rpc('tools/call', { name: tool, arguments: args });
    assert.ok(result && !result.isError, JSON.stringify(error ?? result).slice(0, 500));
    let text = result.content.map(c => c.text ?? '').join('\n');
    // Playwright links its snapshot as a file. Read it here without charging the
    // extra tool call a model would need.
    const link = text.match(/\[Snapshot\]\(([^)]+)\)/);
    if (link) text = text.replace(link[0], () => readFileSync(join(dir, basename(link[1])), 'utf8'));
    if (debug) console.error('---', name, tool, JSON.stringify(args), '\n' + text.slice(0, 700));
    bytes += Buffer.byteLength(text); out.calls++;
    return text;
  };
  try {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
    proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    out.schema = Buffer.byteLength(JSON.stringify((await rpc('tools/list', {})).result.tools));
    const page = await call(name === 'blood' ? step([{ op: 'goto', url }], 'full') : ['browser_navigate', { url }]);
    assert.match(page, /Done 59/);
    out.first = performance.now() - started; out.page = bytes;
    const field = name === 'blood' ? null : ref(page, /textbox "Title"[^\n]*\[ref=(\w+)\]/);
    const add = name === 'blood' ? null : ref(page, /button "Add"[^\n]*\[ref=(\w+)\]/);
    const bloodRef = role => JSON.parse(page).observation.page.elements.find(e => e.role === role).ref;
    for (let i = 0; i < repeats; i++) {
      const value = 'item-' + i; bytes = 0; out.calls = 0;
      const start = performance.now();
      let last;
      if (name === 'blood') {
        // One action per call. This is not the batched path.
        await call(step([{ op: 'fill', ref: bloodRef('textbox'), value }]));
        last = await call(step([{ op: 'click', ref: bloodRef('button') }]));
      } else {
        await call(['browser_type', { element: 'Title', target: field, ref: field, text: value }]);
        last = await call(['browser_click', { element: 'Add', target: add, ref: add }]);
      }
      assert.ok(last.includes('Added ' + value), 'Result missing: ' + last.slice(0, 400));
      out.task.push(performance.now() - start); out.bytes.push(bytes);
    }
    if (name === 'blood') {
      out.batch = [];
      for (let i = 0; i < repeats; i++) {
        const value = 'batch-' + i, start = performance.now();
        const last = await call(step([{ op: 'fill', ref: bloodRef('textbox'), value }, { op: 'click', ref: bloodRef('button') }]));
        assert.ok(last.includes('Added ' + value));
        out.batch.push(performance.now() - start);
      }
    }
    const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map(r => r.trim().split(/\s+/).map(Number));
    const tree = new Set([proc.pid]);
    for (let size = 0; size !== tree.size;) { size = tree.size; for (const [p, parent] of rows) if (tree.has(parent)) tree.add(p); }
    out.rss = rows.reduce((sum, [p, , rss]) => sum + (tree.has(p) ? rss : 0), 0) / 1024;
    out.serverRss = rows.find(([p]) => p === proc.pid)[2] / 1024;
    return out;
  } finally {
    const exited = once(proc, 'exit');
    proc.stdin.end();
    const timer = setTimeout(() => proc.kill(), 5000);
    await exited; clearTimeout(timer);
    rmSync(dir, { recursive: true, force: true });
  }
}

const quantile = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1];
const both = values => ({ p50: +quantile(values, .5).toFixed(1), p95: +quantile(values, .95).toFixed(1) });
const all = Object.fromEntries(Object.keys(drivers).map(name => [name, []]));
try {
  for (let i = 0; i < rounds; i++)
    for (const name of i % 2 ? Object.keys(all).reverse() : Object.keys(all)) all[name].push(await session(name));
} finally { server.close(); }
const report = {};
for (const [name, runs] of Object.entries(all)) report[name] = {
  cold_first_page_ms: both(runs.map(r => r.first)), task_two_calls_ms: both(runs.flatMap(r => r.task)),
  ...(runs[0].batch && { task_batched_ms: both(runs.flatMap(r => r.batch)) }),
  page_bytes: quantile(runs.map(r => r.page), .5), task_bytes: quantile(runs.flatMap(r => r.bytes), .5), tool_schema_bytes: runs[0].schema,
  tree_rss_mib: Math.round(quantile(runs.map(r => r.rss), .5)), server_rss_mib: Math.round(quantile(runs.map(r => r.serverRss), .5)),
  tasks_passed: runs.flatMap(r => r.task).length,
};
console.log(JSON.stringify({ chromium: execFileSync(process.env.CHROMIUM, ['--version'], { encoding: 'utf8' }).trim(), rounds, repeats, report }, null, 2));
