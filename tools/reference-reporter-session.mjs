// A reporter retains its TestCase objects and state between planning and replay.
// Run fixture code only in an isolated child with the fixture as its home.
import { fork } from 'node:child_process';
import { dirname } from 'node:path';
import { once } from 'node:events';

export function reporterSession(dir) {
  let child, closed, stdout = '', stderr = '';
  async function exchange(data) {
    const response = once(child, 'message');
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    try {
      child.send(data);
      const message = await Promise.race([response, closed]);
      if (!message) throw Error(stderr || 'Reporter process exited before responding');
      if (message[0].failure) throw Error(message[0].failure);
      return message[0];
    } finally { clearTimeout(timer); }
  }
  return {
    async plan(reporters, config, catalog) {
      const specs = [];
      const order = new Set();
      function visit(entry) {
        if (order.has(entry)) return;
        for (const dep of entry.deps) visit(dep);
        if (entry.cleanup) visit(entry.cleanup);
        order.add(entry);
      }
      for (const entry of catalog) if (entry.visit && !entry.required) visit(entry);
      const projects = [...order].map(entry => {
        const {project, required, runs, prerequisites} = entry;
        const tests = (required ? prerequisites : runs).flatMap((run, repeat) => run.map(spec => {
          const index = specs.push(spec) - 1;
          const {file, parts, annotations, expectedStatus, modes, locations} = spec;
          return {index, file, parts, annotations, expectedStatus, modes, locations, repeat};
        }));
        return {id:project.id, parallel:project.fullyParallel, required, tests};
      });
      child = fork(new URL('./reference-inline.mjs', import.meta.url), ['plan'], {
        cwd:dir, silent:true, execArgv:[], env:{PATH:dirname(process.execPath), HOME:dir, TMPDIR:dir, NODE_NO_WARNINGS:'1'},
      });
      closed = new Promise(resolve => child.once('close', () => resolve()));
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8');
        stream.on('data', chunk => {
          if (stream === child.stdout) stdout += chunk;
          else stderr += chunk;
          if (stdout.length + stderr.length > 8 << 20) child.kill('SIGKILL');
        });
      }
      const result = await exchange({reporters, config, projects});
      if (!result.tests) return false;
      const keep = new Set();
      for (const {index, annotations, expectedStatus} of result.tests) {
        const spec = specs[index];
        keep.add(spec);
        Object.assign(spec, {annotations, expectedStatus, planned:{annotations, expectedStatus}});
      }
      for (const entry of catalog) {
        if (entry.required) {
          entry.runs = [];
          continue;
        }
        entry.runs = entry.runs.map(run => run.filter(spec => keep.has(spec)));
      }
      return result.skipSharding;
    },
    get started() { return !!child; },
    async replay(report, result, teardownOutput) {
      let override, failure;
      try { ({override} = await exchange({report, result, teardownOutput})); }
      catch (error) { failure = error.message; }
      return {stdout, stderr, failure, override};
    },
    async [Symbol.asyncDispose]() {
      if (child) { child.kill('SIGKILL'); await closed; }
    },
  };
}
