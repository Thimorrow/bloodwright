export function interactive(run) {
  let output = '', ended = false;
  const pending = new Set();
  const controller = new AbortController();
  function wake() {
    for (const waiter of pending) {
      if (output.includes(waiter.text)) waiter.resolve();
      else if (ended) waiter.reject(Error('Runner exited before output: ' + waiter.text + '\n' + output));
      else continue;
      pending.delete(waiter);
    }
  }
  const exited = run({write(text) { output += text; wake(); }, signal:controller.signal})
    .then(result => { output += result.rawOutput; return {exitCode:result.exitCode}; })
    .finally(() => { ended = true; wake(); });
  // The fixture owns the runner even when the caller fails before
  // awaiting exited. Teardown will propagate a genuine runner error.
  exited.catch(error => { for (const waiter of pending) waiter.reject(error); });
  return {
    exited,
    get output() { return output; },
    waitForOutput(text) {
      const waiter = {...Promise.withResolvers(), text};
      pending.add(waiter);
      wake();
      return waiter.promise;
    },
    async dispose() {
      if (!ended) controller.abort();
      await exited;
    },
  };
}
