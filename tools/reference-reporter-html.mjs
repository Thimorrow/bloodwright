// Render Blood results with the static viewer shipped in the benchmark tree.
// No Playwright runner or reporter is invoked.
import { createHash } from 'node:crypto';
import { realpathSync, readdirSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { stripVTControlCharacters } from 'node:util';
import { extname, join, resolve, sep, relative } from 'node:path';
import { ZipWriter } from '../client/har-zip.js';
import { cases } from '../client/project-blob.mjs';
import { testId } from '../client/project-results.mjs';

const assets = new URL('../bench/node_modules/playwright-core/lib/vite/htmlReport/', import.meta.url);
const digest = value => createHash('sha1').update(value).digest('hex');
const weight = stats => stats.unexpected * 1000 + stats.flaky;
function stats(tests) {
  const counts = {total:tests.length, expected:0, unexpected:0, flaky:0, skipped:0};
  for (const test of tests) ++counts[test.outcome];
  return {...counts, ok:!weight(counts)};
}

function identity(config, {test, spec, parents}) {
  const project = config.projects.find(p => p.id === test.projectId);
  return test.id ?? testId(project, resolve(config.rootDir, spec.file), [...parents, spec.title], test.repeatEachIndex);
}

// A missing file has no blob resource. Retain its original reference only for
// our own in-process round trip, never from a path in an external archive.
export function attachmentPaths(report) {
  const paths = new Map();
  for (const row of cases(report)) {
    const id = identity(report.config, row);
    for (const result of row.test.results)
      paths.set(id + ':' + result.retry, result.attachments.map(a => a.path));
  }
  return paths;
}

// A merged archive may describe files from another machine. Read snippets
// only from a local run's explicitly supplied source root.
function stepSnippetReader(root) {
  if (!root) return;
  const files = new Map();
  const base = realpathSync(root);
  return location => {
    if (!location?.file || !(location.line > 0)) return;
    if (!files.has(location.file)) {
      let lines;
      try {
        const path = realpathSync(resolve(base,location.file));
        if (path.startsWith(base + sep) && /\.[cm]?[jt]sx?$/.test(path))
          lines = readFileSync(path,'utf8').split(/\r?\n/);
      } catch { /* Source removed after execution. */ }
      files.set(location.file,lines);
    }
    const lines = files.get(location.file);
    if (!lines || lines.length < location.line) return;
    const start = Math.max(0,location.line - 2);
    return lines.slice(start,location.line + 1).map((text,index) => {
      const n = start + index + 1;
      return (n === location.line ? '> ' : '  ') + n + ' | ' + text;
    }).join('\n');
  };
}

function steps(items = [], snippet) {
  const rows = [];
  let previous;
  for (const step of items) {
    const skip = step.annotations?.find(a => a.type === 'skip');
    const title = skip ? step.title + ' (skipped' + (skip.description ? ': ' + skip.description : '') + ')' : step.title;
    const attachments = step.attachmentIndices ?? step.attachments ?? [];
    const site = step.location;
    const leaf = site?.file && !step.error && step.duration >= 0 && !step.steps?.length && !attachments.length;
    const key = leaf && JSON.stringify([step.category,title,step.subtitle,site.file,site.line,site.column]);
    if (key && key === previous) {
      rows.at(-1).count++;
      rows.at(-1).duration += step.duration;
      continue;
    }
    previous = key;
    rows.push({...step,title,duration:step.duration ?? -1,skipped:!!skip,count:1,error:step.error?.message ?? step.error,
      snippet:snippet?.(site),attachments,steps:steps(step.steps,snippet)});
  }
  return rows;
}

export async function writeHTML(report, folder, options, safe, paths, declarations) {
  const {mime} = createRequire(new URL('../bench/package.json', import.meta.url))('playwright-core/lib/utilsBundle');
  const zip = new ZipWriter();
  const add = (name, data) => zip.add(name, Buffer.from(JSON.stringify(data)));
  mkdirSync(folder, {recursive:true});
  const output = (name, body) => writeFileSync(safe(join(folder, name)), body);
  function attachment({name, contentType, path, body}) {
    let bytes;
    if (path) {
      try { bytes = readFileSync(safe(path)); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return {name, contentType, path};
      }
    } else if (body !== undefined) {
      bytes = Buffer.from(body, 'base64');
      const encoding = /charset=([\w-]+)/i.exec(contentType)?.[1] ?? 'utf8';
      if (/^(text\/|application\/json)/.test(contentType) && Buffer.isEncoding(encoding))
        return {name, contentType, body:bytes.toString(encoding)};
    } else return {name, contentType};
    const extension = extname(path ?? name).slice(1).replace(/[^a-z0-9_-]+/gi, '-') || mime.getExtension(contentType) || 'dat';
    const file = digest(bytes) + '.' + extension;
    mkdirSync(safe(join(folder, 'data')), {recursive:true});
    output(join('data', file), bytes);
    return {name, contentType, path:(options.attachmentsBaseURL ?? 'data/') + file};
  }
  const snippet = options.noSnippets ? undefined : stepSnippetReader(report.config.rootDir);
  const annotationsFor = values => values?.map(a => a.description == null || typeof a.description === 'string'
    ? a : {...a, description:String(a.description)});
  let hasTrace = false;
  function attempt(result, id) {
    if (result.attachments.some(a => a.name === 'trace')) hasTrace = true;
    const originals = paths?.get(id + ':' + result.retry);
    const attachments = result.attachments.map((item, index) => {
      if (!item.path && item.body === undefined && originals?.[index])
        return {...item, path:safe(originals[index])};
      return attachment(item);
    });
    for (const name of ['stdout', 'stderr']) {
      const body = result[name].map(chunk => chunk.text ?? Buffer.from(chunk.buffer, 'base64').toString()).join('');
      if (body) attachments.push({name, contentType:'text/plain', body:stripVTControlCharacters(body)});
    }
    const {startTime, duration, retry, status, workerIndex, annotations, errors} = result;
    const formatted = errors.map(error => {
      if (!error.message || error.message.includes('\x1b[')) return error;
      const expected = error.message.match(/^Expected: "(.+)"$/m)?.[1];
      const message = error.message.replace(/^(Expected|Received): (.+)$/gm, (_, kind, value) => {
        if (kind === 'Received' && expected && value.startsWith('"') && value.endsWith('"')) {
          const index = value.indexOf(expected, 1);
          if (index >= 1 && index + expected.length < value.length) {
            const highlight = text => text ? '\x1b[7m' + text + '\x1b[27m' : '';
            value = '"' + highlight(value.slice(1, index)) + expected + highlight(value.slice(index + expected.length, -1)) + '"';
          }
        }
        return kind + ': \x1b[' + (kind === 'Received' ? '31' : '32') + 'm' + value + '\x1b[39m';
      });
      const frame = options.noSnippets ? undefined : error.snippet || snippet?.(error.location);
      return {...error, message:frame ? message + '\n\n' + frame.replace(/^(> *\d+ \|)/m, '\x1b[36m$1\x1b[39m') : message};
    });
    return {startTime, duration, retry, status, workerIndex, annotations:annotationsFor(annotations), errors:formatted, attachments, steps:steps(result.steps, snippet)};
  }

  const {config} = report;
  const files = [], all = [];
  for (const [fileName, rows] of Map.groupBy(cases(report), row => row.spec.file)) {
    const fileId = digest(fileName).slice(0, 20);
    // JSON suites store child suites apart from their direct tests.
    // Restore declaration order while keeping project and retry ties stable.
    const declaration = ({parents,spec}) => declarations?.get(JSON.stringify([fileName, ...parents, spec.title]));
    rows.sort((a,b) => {
      const first = declaration(a), second = declaration(b);
      if (first && second) return first.order - second.order;
      return a.spec.line - b.spec.line || a.spec.column - b.spec.column;
    });
    const tests = rows.map(({parents, spec, test}) => {
      const id = identity(config, {test, spec, parents});
      const results = test.results.map(result => attempt(result, id));
      return {testId:id, projectName:test.projectName, title:spec.title, path:parents, results,
        location:{file:declaration({parents, spec})?.file ?? fileName, line:spec.line, column:spec.column}, tags:[...new Set(spec.tags)].map(tag => '@' + tag),
        annotations:annotationsFor(test.annotations), outcome:test.status, repeatEachIndex:test.repeatEachIndex || undefined,
        ok:['expected','flaky'].includes(test.status), duration:results.reduce((n, r) => n + r.duration, 0)};
    });
    all.push(...tests);
    await add(fileId + '.json', {fileId, fileName, tests});
    const summaries = tests.map(({results, ...test}) => ({...test,
      results:results.map(({startTime, workerIndex, attachments}) => ({startTime, workerIndex,
        attachments:attachments.map(({name, contentType, path}) => ({name, contentType, path}))}))}));
    const priority = {unexpected:2, flaky:1, expected:0, skipped:0};
    summaries.sort((a, b) => priority[b.outcome] - priority[a.outcome]);
    files.push({fileId, fileName, stats:stats(tests), tests:summaries});
  }
  files.sort((a, b) => weight(b.stats) - weight(a.stats));
  await add('report.json', {files, stats:stats(all), metadata:config.metadata ?? {}, options, machines:[],
    projectNames:config.projects.map(p => p.name), errors:report.errors.map(error => {
      const site = error.location;
      if (!site || !error.message || error.message.includes('at ' + site.file + ':')) return error.message;
      const location = '   at ' + relative(config.rootDir, resolve(config.rootDir, site.file)) + ':' + site.line;
      const frame = error.message.search(/^(?:>| ) *[0-9]+ \|/m);
      return frame < 0 ? error.message + '\n' + location :
        error.message.slice(0, frame) + location + '\n\n' + error.message.slice(frame);
    }),
    startTime:Date.parse(report.stats.startTime), duration:report.stats.duration});
  if (hasTrace) {
    // Serve the pinned static trace viewer alongside the HTML report.
    const viewer = fileURLToPath(new URL('../traceViewer/', assets));
    for (const entry of readdirSync(viewer, {recursive:true, withFileTypes:true})) {
      if (!entry.isFile() || entry.name.startsWith('uiMode')) continue;
      const dir = join('trace', relative(viewer, entry.parentPath));
      mkdirSync(safe(join(folder, dir)), {recursive:true});
      output(join(dir, entry.name), readFileSync(join(entry.parentPath, entry.name)));
    }
  }
  const asset = name => readFileSync(new URL(name, assets), 'utf8');
  let html = asset('index.html');
  if (options.doNotInlineAssets) {
    for (const file of ['report.css','report.js']) output(file, asset(file));
  } else {
    html = html.replace(/<script type="module"[^>]*><\/script>/, () => '<script type="module">' + asset('report.js') + '</script>')
      .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + asset('report.css') + '</style>');
  }
  output('index.html', html + '<template id="playwrightReportBase64">data:application/zip;base64,' +
    Buffer.concat([...zip.output()]).toString('base64') + '</template>');
}
