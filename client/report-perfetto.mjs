import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { cases } from './project-blob.mjs';
import { diagnosticText } from './report-filter.mjs';

// Palette names understood by chrome://tracing.
const colors = {passed:'good', failed:'bad', timedOut:'terrible', interrupted:'yellow', skipped:'grey'};
const pid = 1;

export function perfettoPath(env, base, outputFile, cwd = base) {
  if (env.PLAYWRIGHT_PERFETTO_OUTPUT_FILE) return resolve(cwd, env.PLAYWRIGHT_PERFETTO_OUTPUT_FILE);
  const {PLAYWRIGHT_PERFETTO_OUTPUT_DIR:dir, PLAYWRIGHT_PERFETTO_OUTPUT_NAME:name} = env;
  if (name) return resolve(dir ? resolve(cwd, dir) : resolve(base, 'test-results'), name);
  return resolve(base, outputFile ?? 'test-results/perfetto.json');
}

const time = value => new Date(value).getTime();
const annotation = ({type, description}) => description ? type + ': ' + description : type;
const errorText = error => diagnosticText(error).replace(/\x1b\[[0-9;]*m/g, '');
const stepEnd = step => (step.steps ?? []).filter(child => child.startTime).reduce((end, child) => Math.max(end, stepEnd(child)),
  time(step.startTime) + Math.max(0, step.duration ?? 0));

export function perfettoReport(report) {
  const {rootDir, projects = []} = report.config;
  const file = path => relative(rootDir, path).split(sep).join('/');
  const location = site => site && resolve(rootDir, site.file) && file(resolve(rootDir, site.file)) + ':' + site.line + ':' + site.column;
  const attachment = item => item.path ? file(item.path) : item.name;
  const started = time(report.stats.startTime);
  const events = [], lanes = new Map();

  function appendStep(step, tid, from, to) {
    // Steps without a recorded start cannot be placed on the timeline.
    if (!step.startTime) return;
    const start = time(step.startTime);
    const ts = Math.min(Math.max(start, from), to);
    const end = Math.min(Math.max(step.duration >= 0 ? start + step.duration : to, ts), to);
    const args = {};
    if (step.params) args.params = step.params;
    if (step.location) args.location = location(step.location);
    if (step.annotations?.length) args.annotations = step.annotations.map(annotation);
    if (step.attachments?.length) args.attachments = step.attachments.map(attachment);
    if (step.error) args.error = errorText(step.error);
    const name = step.subtitle ? step.title + ' ' + step.subtitle : step.title;
    events.push({name, cat:step.category ?? 'test.step', ph:'X', ts, dur:end - ts, pid, tid,
      cname:step.error ? 'bad' : undefined, args});
    for (const child of step.steps ?? []) appendStep(child, tid, ts, end);
  }

  const entries = [...cases(report)].flatMap(entry => entry.test.results.map(result =>
    ({...entry, result, start:time(result.startTime ?? started)}))).sort((a, b) => a.start - b.start);
  // Millisecond rounding can overlap sequential attempts. Bound the parent
  // before laying out its children so all slices end within the same lane.
  for (let i = entries.length - 1; i >= 0; --i) {
    const entry = entries[i];
    const lane = Math.max(0, entry.result.parallelIndex ?? 0);
    entry.nextStart = lanes.get(lane) ?? Infinity;
    lanes.set(lane, entry.start);
  }
  for (const {parents, spec, test, result, start, nextStart} of entries) {
    const lane = Math.max(0, result.parallelIndex ?? 0);
    const end = Math.min(nextStart, (result.steps ?? []).filter(step => step.startTime).reduce((n, step) => Math.max(n, stepEnd(step)),
      start + Math.max(0, result.duration)));
    const tid = lane + 1;
    const project = projects.find(item => item.id === test.projectId);
    const args = {status:result.status, expectedStatus:test.expectedStatus, testId:test.id ?? spec.id,
      workerIndex:result.workerIndex, parallelIndex:result.parallelIndex, timeout:test.timeout ?? project?.timeout,
      location:location({file:spec.file, line:spec.line, column:spec.column})};
    const titles = [...parents, spec.title];
    if (titles.length > 1) args.title = titles.join(' › ');
    if (test.projectName) args.project = test.projectName;
    if (result.retry) args.retry = result.retry;
    if (spec.tags?.length) args.tags = spec.tags.map(tag => '@' + tag.replace(/^@/, '')).join(' ');
    const annotations = result.annotations ?? test.annotations;
    if (annotations?.length) args.annotations = annotations.map(annotation);
    if (result.attachments?.length) args.attachments = result.attachments.map(attachment);
    const errors = result.errors?.length ? result.errors : result.error ? [result.error] : [];
    if (errors.length) args.errors = errors.map(errorText);
    for (const stream of ['stdout', 'stderr']) {
      const text = (result[stream] ?? []).map(chunk => chunk.text ?? Buffer.from(chunk.buffer, 'base64').toString()).join('');
      if (text) args[stream] = text;
    }
    events.push({name:spec.title, cat:'test', ph:'X', ts:start, dur:end - start, pid, tid, cname:colors[result.status], args});
    for (const step of result.steps ?? []) appendStep(step, tid, start, end);
  }
  // The finished report has no error timestamps, so global errors mark the end of the run.
  for (const error of report.errors)
    events.push({name:'error', cat:'error', ph:'i', s:'g', ts:started + report.stats.duration, pid, tid:0,
      cname:'bad', args:{error:errorText(error)}});

  const meta = (name, tid, args) => ({name, cat:'__metadata', ph:'M', ts:0, pid, tid, args});
  const metadata = [meta('process_name', 0, {name:'Playwright Test'}), meta('process_sort_index', 0, {sort_index:0})];
  for (const lane of [...lanes.keys()].sort((a, b) => a - b))
    metadata.push(meta('thread_name', lane + 1, {name:'Worker ' + lane}), meta('thread_sort_index', lane + 1, {sort_index:lane + 1}));
  const origin = events.reduce((n, event) => Math.min(n, event.ts), started);
  events.sort((a, b) => a.ts - b.ts);
  for (const event of events) {
    event.ts = Math.round((event.ts - origin) * 1000);
    if (event.dur !== undefined) event.dur = Math.round(event.dur * 1000);
  }
  return {traceEvents:[...metadata, ...events], displayTimeUnit:'ms', metadata:{
    'start-time':new Date(started).toISOString(), duration:report.stats.duration,
    status:report.stats.unexpected || report.errors.length ? 'failed' : 'passed'}};
}

export function writePerfetto(path, report) {
  const text = JSON.stringify(perfettoReport(report));
  mkdirSync(dirname(path), {recursive:true});
  writeFileSync(path, path.endsWith('.gz') ? gzipSync(text) : text);
}
