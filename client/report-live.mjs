import { openSync, readSync, closeSync } from 'node:fs';
import { failurePrinter } from './report-filter.mjs';

// The worker writes output and completion records to the same ordered journal.
// Only parse complete lines. Drain the last bytes before the scheduler clears it.
export function followAttempts(file, write, omitTags, seen) {
  const descriptor = openSync(file, 'r');
  const printer = failurePrinter(write);
  const bytes = Buffer.alloc(65536);
  let pending = Buffer.alloc(0);
  function drain() {
    for (;;) {
      const n = readSync(descriptor, bytes);
      if (!n) return;
      pending = Buffer.concat([pending, bytes.subarray(0,n)]);
      let newline;
      while ((newline = pending.indexOf(10)) !== -1) {
        const event = JSON.parse(pending.subarray(0,newline));
        pending = pending.subarray(newline + 1);
        if (event.stream) printer.stream(event.text);
        if (!event.finished || event.tail) continue;
        const [project,path,title,retry] = JSON.parse(event.key);
        const tags = omitTags ? [] : event.tags.filter(tag => !title.split(/\s+/).includes(tag));
        if (seen) seen.add(event.testId + ':' + retry);
        const name = [title,...tags].join(' ');
        printer.attempt(JSON.stringify([project,path,title]), name, {
          ...event, retry, errors:event.details?.map(error => event.status === 'timedOut' ?
            {...error,message:error.message.replace(/^Error: /,'')} : error),
        }, event.expectedStatus);
      }
    }
  }
  let failure;
  const timer = setInterval(() => {
    try { drain(); } catch (error) { failure = error; clearInterval(timer); }
  }, 10);
  return () => {
    clearInterval(timer);
    try {
      if (failure) throw failure;
      drain();
    } finally { closeSync(descriptor); }
  };
}
