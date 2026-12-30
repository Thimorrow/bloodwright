// The host speaks a protocol over its stdout. A process started by a test with
// inherited stdio must not write into it, so it gets a file, and the host
// passes the content on as output of the test, also for synchronous calls.
import { AsyncResource } from 'node:async_hooks';
import childProcess from 'node:child_process';
import { closeSync, openSync, readSync, statSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

const names = {1:'stdout', 2:'stderr'};

// shortcut: the output of a running child appears when it exits or a test ends, read the files on a timer for live output
export function captureChildOutput(dir) {
  const captures = new Set(), finished = new Set();
  let count = 0;
  // Every child has its own files, whose content belongs to the test which started it.
  // They are open here only while it starts, so many children do not reach the limit of open files.
  function redirect(stdio) {
    const list = typeof stdio === 'string' ? [stdio, stdio, stdio] : stdio;
    if (!Array.isArray(list)) return {stdio};
    const files = new Map();
    function open(target) {
      if (!files.has(target)) {
        const path = join(dir, '.child-' + process.pid + '-' + count++);
        files.set(target, {path, fd:openSync(path, 'a', 0o600), position:0});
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
      const end = statSync(file.path).size;
      if (end <= file.position) continue;
      const fd = openSync(file.path, 'r');
      try {
        while (file.position < end) {
          const data = Buffer.alloc(Math.min(65536, end - file.position));
          const count = readSync(fd, data, 0, data.length, file.position);
          if (!count) break;
          file.position += count;
          write(target, data.subarray(0, count));
        }
      } finally { closeSync(fd); }
    }
  }
  function started(capture) {
    for (const {fd} of capture?.files.values() ?? []) closeSync(fd);
  }
  // Descendants can still write after their parent exits. Check those files
  // once more at worker shutdown, without keeping their descriptors open.
  function flush(final = false) {
    for (const capture of captures) {
      read(capture);
      if (!capture.exited && !final) continue;
      captures.delete(capture);
      finished.add(capture);
    }
    if (!final) return;
    for (const capture of finished) {
      read(capture);
      for (const {path} of capture.files.values()) unlinkSync(path);
    }
    finished.clear();
  }
  const {spawn} = childProcess.ChildProcess.prototype;
  childProcess.ChildProcess.prototype.spawn = function(options) {
    // Our own driver logs to the host, not to the test.
    const {stdio, capture} = options?.keepStdio ? options : redirect(options?.stdio);
    if (capture) this.once('exit', () => { capture.exited = true; if (captures.has(capture)) read(capture); });
    let failed = true;
    try { return failed = spawn.call(this, {...options, stdio}); }
    finally {
      started(capture);
      if (failed && capture) capture.exited = true;
    }
  };
  for (const name of ['spawnSync','execSync','execFileSync']) {
    const call = childProcess[name];
    childProcess[name] = (...args) => {
      const at = args.findLastIndex(value => value && typeof value === 'object' && !Array.isArray(value));
      if (!args[at]?.stdio) return call(...args);
      const {stdio, capture} = redirect(args[at].stdio);
      args[at] = {...args[at], stdio};
      try { return call(...args); }
      finally { if (capture) { started(capture); capture.exited = true; read(capture); } }
    };
  }
  syncBuiltinESMExports();
  return flush;
}
