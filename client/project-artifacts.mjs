// Captures are opt-in. Hold temporary files until after fixture and worker
// cleanup so a teardown error also counts as an unexpected result.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const traceModes = ['off','on','on-first-retry','on-all-retries','retain-on-failure',
  'retain-on-first-failure','retain-on-failure-and-retries'];
const screenshotModes = ['off','on','only-on-failure','on-first-failure'];
function normalize(value, modes, name) {
  const options = typeof value === 'string' ? {mode:value} : value ?? {mode:'off'};
  if (!modes.includes(options.mode)) throw Error('Unsupported ' + name + ' mode: ' + options.mode);
  return options;
}

export function validateCaptures(use) {
  normalize(use.trace, traceModes, 'trace');
  normalize(use.screenshot, screenshotModes, 'screenshot');
}

export function captures(info, dir) {
  const pending = [];
  let folder, traces = 0, number = 0;
  const stage = (name, contentType, file, retain) => {
    folder ??= mkdtempSync(join(dir, 'capture-'));
    const path = join(folder, file);
    pending.push({name, contentType, file, path, retain});
    return path;
  };
  return {
    async start(context, trace, screenshot) {
      const {mode, ...options} = normalize(trace, traceModes, 'trace');
      const {mode:shot, ...shotOptions} = normalize(screenshot, screenshotModes, 'screenshot');
      const retry = info.retry;
      const recording = mode === 'on' || mode === 'retain-on-failure' || mode === 'retain-on-failure-and-retries' ||
        (mode === 'retain-on-first-failure' && retry === 0) || (mode === 'on-first-retry' && retry === 1) ||
        (mode === 'on-all-retries' && retry > 0);
      if (recording) await context.tracing.start({title:info.title, screenshots:true, snapshots:true, ...options});
      return async () => {
        if (context.isClosed()) return;
        const failed = info.status !== 'skipped' && info.status !== info.expectedStatus;
        if (recording) {
          const retain = !mode.startsWith('retain-') || (mode === 'retain-on-failure-and-retries' && retry > 0);
          const file = ++traces === 1 ? 'trace.zip' : 'trace-' + traces + '.zip';
          const path = stage('trace', 'application/zip', file, retain);
          await context.tracing.stop({path});
        }
        if (shot === 'on' || (failed && (shot === 'only-on-failure' || (shot === 'on-first-failure' && retry === 0)))) {
          for (const page of context.pages()) {
            if (page.isClosed()) continue;
            const path = stage('screenshot', 'image/png', 'test-' + (failed ? 'failed-' : 'finished-') + (++number) + '.png', true);
            await page.screenshot({...shotOptions, path, type:'png'});
          }
        }
      };
    },
    finish(result) {
      try {
        for (const {file, name, contentType, path, retain} of pending) {
          if (!retain && result.ok) continue;
          const destination = info.outputPath(file);
          copyFileSync(path, destination);
          info.attachments.push({name, contentType, path:destination});
        }
      } finally {
        if (folder) rmSync(folder, {recursive:true, force:true});
      }
    },
  };
}
