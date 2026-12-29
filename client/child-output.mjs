// The host speaks a protocol over its stdout. A process started by a test with
// inherited stdio must not write into it, so it gets a file, and the host
// passes the content on as output of the test, also for synchronous calls.
import { AsyncResource } from 'node:async_hooks';
import childProcess from 'node:child_process';
import { closeSync, openSync, readSync, fstatSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const names = {1:'stdout', 2:'stderr'};

// shortcut: the output of a running child appears when it exits or a test ends, read the files on a timer for live output
export function captureChildOutput(dir) {
  const captures = new Set();
  let count = 0;
  // Every child has its own files, whose content belongs to the test which started it.
  function redirect(stdio) {
    const list = typeof stdio === 'string' ? [stdio, stdio, stdio] : stdio;
    if (!Array.isArray(list)) return {stdio};
    const files = new Map();
    function open(target) {
      if (!files.has(target)) {
        const path = join(dir, '.child-' + process.pid + '-' + count++);
        files.set(target, {fd:openSync(path, 'a+', 0o600), position:0});
        unlinkSync(path);
      }
      return files.get(target).fd;
    }
    const redirected = list.map((item, index) => {
      const target = item === 'inherit' ? index : typeof item === 'number' ? item : item?.fd;
      return names[target] ? open(target) : item;
    });
    if (!files.size) return {stdio};
    const capture = {files, exited:false, write:AsyncResource.bind((target, data) => process[names[target]].write(data))};
    captures.add(capture);
    return {stdio:redirected, capture};
  }
  function read({files, write}) {
    for (const [target, file] of files) {
      const size = fstatSync(file.fd).size - file.position;
      if (size <= 0) continue;
      const data = Buffer.alloc(size);
      file.position += readSync(file.fd, data, 0, size, file.position);
      write(target, data);
    }
  }
  // Its own children can write after a process has exited, so files stay open until the test ends.
  function flush() {
    for (const capture of captures) {
      read(capture);
      if (!capture.exited) continue;
      for (const {fd} of capture.files.values()) closeSync(fd);
      captures.delete(capture);
    }
  }
  const {spawn} = childProcess.ChildProcess.prototype;
  childProcess.ChildProcess.prototype.spawn = function(options) {
    // Our own driver logs to the host, not to the test.
    const {stdio, capture} = options?.keepStdio ? options : redirect(options?.stdio);
    if (capture) this.once('exit', () => { capture.exited = true; if (captures.has(capture)) read(capture); });
    const failed = spawn.call(this, {...options, stdio});
    if (failed && capture) capture.exited = true;
    return failed;
  };
  for (const name of ['spawnSync','execSync','execFileSync']) {
    const call = childProcess[name];
    childProcess[name] = (...args) => {
      const at = args.findLastIndex(value => value && typeof value === 'object' && !Array.isArray(value));
      if (!args[at]?.stdio) return call(...args);
      const {stdio, capture} = redirect(args[at].stdio);
      args[at] = {...args[at], stdio};
      try { return call(...args); }
      finally { if (capture) { capture.exited = true; read(capture); } }
    };
  }
  syncBuiltinESMExports();
  return flush;
}
