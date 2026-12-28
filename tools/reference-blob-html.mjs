// Feed the installed, unmodified report viewer with Blood's merged event data.
// Only the trusted reference adapter has the pinned development assets.
import {copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, relative, extname} from 'node:path';
import {createHash} from 'node:crypto';
import {stripVTControlCharacters} from 'node:util';
import {cases} from './reference-blob.mjs';
import {diagnosticText, htmlArchive} from '../client/report-filter.mjs';

export async function writeMergedHtml(report, folder, safe) {
  const view = structuredClone(report);
  const asset = name => readFileSync(new URL('../bench/node_modules/playwright-core/lib/vite/htmlReport/' + name, import.meta.url), 'utf8');
  mkdirSync(safe(folder), {recursive:true});
  let hasTrace = false;
  function attachment({name, contentType, path, body}) {
    if (name === 'trace') hasTrace = true;
    if (!path && body === undefined) return {name, contentType};
    const bytes = path ? readFileSync(safe(path)) : Buffer.from(body, 'base64');
    if (!path && /^(text\/|application\/json)/.test(contentType))
      return {name, contentType, body:bytes.toString()};
    const extension = extname(path ?? name);
    const file = createHash('sha1').update(bytes).digest('hex') + (/^\.\w+$/.test(extension) ? extension : '.dat');
    mkdirSync(safe(join(folder, 'data')), {recursive:true});
    writeFileSync(safe(join(folder, 'data', file)), bytes);
    return {name, contentType, path:'data/' + file};
  }
  function step(item) {
    const location = item.location;
    const skip = item.annotations?.find(a => a.type === 'skip');
    return {...item, location:location && {...location, file:relative(report.config.rootDir, location.file)},
      count:1, skipped:!!skip, error:item.error?.message, attachments:item.attachmentIndices ?? [],
      steps:(item.steps ?? []).map(step)};
  }
  for (const {test} of cases(view)) for (const result of test.results) {
    result.steps = (result.steps ?? []).map(step);
    result.errors = result.errors.map(error => ({message:diagnosticText(error)}));
    result.attachments = result.attachments.map(attachment);
    for (const name of ['stdout', 'stderr']) {
      const body = result[name].map(chunk => chunk.text ?? Buffer.from(chunk.buffer,'base64').toString()).join('');
      if (body) result.attachments.push({name, contentType:'text/plain', body:stripVTControlCharacters(body)});
    }
  }
  if (hasTrace) {
    const source = new URL('../bench/node_modules/playwright-core/lib/vite/traceViewer/', import.meta.url);
    for (const subdir of ['', 'assets/']) {
      const dir = new URL(subdir, source);
      mkdirSync(safe(join(folder, 'trace', subdir)), {recursive:true});
      for (const file of readdirSync(dir, {withFileTypes:true})) {
        if (!file.isFile() || file.name.endsWith('.map')) continue;
        copyFileSync(new URL(file.name, dir), safe(join(folder, 'trace', subdir, file.name)));
      }
    }
  }
  const archive = await htmlArchive(view, true);
  const html = asset('index.html').replace(/<script type="module"[^>]*><\/script>/, () => '<script type="module">' + asset('report.js') + '</script>')
    .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>' + asset('report.css') + '</style>');
  writeFileSync(safe(join(folder,'index.html')), html + '<template id="playwrightReportBase64">data:application/zip;base64,' + archive + '</template>');
}
