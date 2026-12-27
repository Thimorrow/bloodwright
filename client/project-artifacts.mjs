// Captures are opt-in. Hold temporary files until after fixture and worker
// cleanup so a teardown error also counts as an unexpected result.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const recordingModes = ['off','on','on-first-retry','on-all-retries','retain-on-failure',
  'retain-on-first-failure','retain-on-failure-and-retries'];
const screenshotModes = ['off','on','only-on-failure','on-first-failure'];
function normalize(value, modes, name) {
  const options = typeof value === 'string' ? {mode:value} : value ?? {mode:'off'};
  if (!modes.includes(options.mode)) throw Error('Unsupported ' + name + ' mode: ' + options.mode);
  return options;
}

// Traces and videos share their modes.
const records = (mode, retry) => mode === 'on' || mode === 'retain-on-failure' || mode === 'retain-on-failure-and-retries' ||
  (mode === 'retain-on-first-failure' && retry === 0) || (mode === 'on-first-retry' && retry === 1) ||
  (mode === 'on-all-retries' && retry > 0);
const retains = (mode, retry) => !mode.startsWith('retain-') || (mode === 'retain-on-failure-and-retries' && retry > 0);

function videoOptions(value) {
  const {mode, size, fps, ...unknown} = normalize(value === 'retry-with-video' ? 'on-first-retry' : value, recordingModes, 'video');
  const [name] = Object.keys(unknown);
  if (name) throw Error('Unsupported video option: ' + name);
  return {mode, size, fps};
}

export function validateCaptures(use) {
  normalize(use.trace, recordingModes, 'trace');
  videoOptions(use.video);
  normalize(use.screenshot, screenshotModes, 'screenshot');
}

export function captures(info, dir) {
  const pending = [];
  const screenshotters = [];
  const snapped = new WeakSet();
  let folder, traces = 0, number = 0, videos = 0;
  const stage = (name, contentType, file, retain) => {
    folder ??= mkdtempSync(join(dir, 'capture-'));
    const path = join(folder, file);
    pending.push({name, contentType, file, path, retain});
    return path;
  };
  return {
    // Only the context fixture records. Its files are complete after the context has closed.
    video(value) {
      const {mode, ...options} = videoOptions(value);
      if (!records(mode, info.retry)) return;
      const pages = [];
      return {
        options:{...options, dir:folder ??= mkdtempSync(join(dir, 'capture-'))},
        follow: context => context.on('page', page => pages.push(page)),
        async save() {
          for (const page of pages) {
            const file = 'video' + (videos ? '-' + videos : '') + '.webm';
            videos++;
            // A failed encoder has already issued a warning. It must not fail the test.
            await page.video().saveAs(join(folder, file)).then(
              () => stage('video', 'video/webm', file, retains(mode, info.retry)), () => {});
          }
        },
      };
    },
    async start(context, trace, screenshot) {
      const {mode, ...options} = normalize(trace, recordingModes, 'trace');
      const {mode:shot, ...shotOptions} = normalize(screenshot, screenshotModes, 'screenshot');
      const retry = info.retry;
      const recording = records(mode, retry);
      const shouldSnap = shot === 'on' || shot === 'only-on-failure' || (shot === 'on-first-failure' && retry === 0);
      const snap = async () => {
        if (!shouldSnap || context.isClosed()) return;
        const failed = info.status !== 'skipped' && info.status !== info.expectedStatus;
        for (const page of context.pages()) {
          if (page.isClosed() || snapped.has(page)) continue;
          snapped.add(page);
          const path = stage('screenshot', 'image/png', 'test-' + (failed ? 'failed-' : 'finished-') + (++number) + '.png', shot === 'on');
          await page.screenshot({...shotOptions, path, type:'png'}).catch(() => {});
        }
      };
      if (shouldSnap) screenshotters.push(snap);
      if (recording) await context.tracing.start({title:info.title, screenshots:true, snapshots:true, ...options});
      return async () => {
        if (context.isClosed()) return;
        if (recording) {
          const file = ++traces === 1 ? 'trace.zip' : 'trace-' + traces + '.zip';
          const path = stage('trace', 'application/zip', file, retains(mode, retry));
          await context.tracing.stop({path});
        }
        await snap();
      };
    },
    async snapshot() {
      for (const snap of screenshotters) await snap();
    },
    finish(result) {
      try {
        for (const {file, name, contentType, path, retain} of pending) {
          if (!retain && result.ok) continue;
          const destination = info.outputPath(name === 'screenshot' && !result.ok ?
            file.replace('test-finished-', 'test-failed-') : file);
          copyFileSync(path, destination);
          info.attachments.push({name, contentType, path:destination});
        }
      } finally {
        if (folder) rmSync(folder, {recursive:true, force:true});
      }
    },
  };
}
