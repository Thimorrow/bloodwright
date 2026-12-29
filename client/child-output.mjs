// The host speaks a protocol over its stdout. A process started by a test with
// inherited stdio must not write into it, so it gets a file, and the host
// passes the content on as output of the test, also for synchronous calls.
import childProcess from 'node:child_process';
import { openSync, readSync, fstatSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const names = {1:'stdout', 2:'stderr'};

// shortcut: the output of a running child appears when it exits or its test ends, read the files on a timer for live output
export function captureChildOutput(dir) {
  const files = new Map();
  function open(target) {
    if (!files.has(target)) {
      const path = join(dir, '.child-' + process.pid + '-' + target);
      files.set(target, {fd:openSync(path, 'a+', 0o600), position:0});
      unlinkSync(path);
    }
    return files.get(target).fd;
  }
  function redirect(stdio) {
    const list = typeof stdio === 'string' ? [stdio, stdio, stdio] : stdio;
    if (!Array.isArray(list)) return stdio;
    return list.map((item, index) => {
      const target = item === 'inherit' ? index : typeof item === 'number' ? item : item?.fd;
      return names[target] ? open(target) : item;
    });
  }
  function flush() {
    for (const [target, file] of files) {
      const size = fstatSync(file.fd).size - file.position;
      if (size <= 0) continue;
      const data = Buffer.alloc(size);
      file.position += readSync(file.fd, data, 0, size, file.position);
      process[names[target]].write(data);
    }
  }
  const {spawn} = childProcess.ChildProcess.prototype;
  childProcess.ChildProcess.prototype.spawn = function(options) {
    // Our own driver logs to the host, not to the test.
    const stdio = options?.keepStdio ? options.stdio : redirect(options?.stdio);
    if (stdio !== options?.stdio) this.once('exit', flush);
    return spawn.call(this, {...options, stdio});
  };
  for (const name of ['spawnSync','execSync','execFileSync']) {
    const call = childProcess[name];
    childProcess[name] = (...args) => {
      const at = args.findLastIndex(value => value && typeof value === 'object' && !Array.isArray(value));
      if (args[at]?.stdio) args[at] = {...args[at], stdio:redirect(args[at].stdio)};
      try { return call(...args); }
      finally { flush(); }
    };
  }
  syncBuiltinESMExports();
  return flush;
}
