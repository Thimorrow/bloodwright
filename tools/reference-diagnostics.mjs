// Only use source supplied by the fixture loader. An exception can carry
// arbitrary stack text and must never select a file to read.
import { SourceMap } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

export function originalLocation(file, source, site) {
  const match = source?.match(/\/\/[#@]\s*sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)/);
  if (!match) return site;
  try {
    const data = JSON.parse(Buffer.from(match[1], 'base64'));
    const entry = new SourceMap(data).findEntry(site.line - 1, site.column - 1);
    if (!entry.originalSource) return site;
    // The source name is display metadata. No external map or source fetch.
    return {file:resolve(dirname(file), data.sourceRoot ?? '', entry.originalSource),
      line:entry.originalLine + 1, column:entry.originalColumn + 1};
  } catch { return site; }
}

export function codeFrame(source, location) {
  const {line, column} = location;
  const lines = source.split(/\r?\n/);
  if (!lines[line - 1]) return;
  const end = Math.min(line + 3, lines.length);
  const width = String(end).length;
  const frame = [];
  for (let n = Math.max(1, line - 2); n <= end; ++n) {
    const text = lines[n - 1];
    frame.push((n === line ? '> ' : '  ') + String(n).padStart(width) + ' | ' + text);
    if (n === line)
      frame.push(' '.repeat(width + 3) + '| ' + text.slice(0, column - 1).replace(/[^\t]/g, ' ') + '^');
  }
  return frame.join('\n');
}

export function diagnostics(sources, root) {
  const boxes = new WeakMap();
  function serialize(error, chain = new Set()) {
    if (!(error instanceof Error)) return {value:inspect(error, {colors:false})};
    if (chain.has(error) || chain.size >= 32) return {message:'[Circular or deeply nested cause]'};
    chain.add(error);
    const message = (error.matcherResult ? 'Error' : error.name || 'Error') +
      (error.message ? ': ' + error.message : '');
    const frames = String(boxes.get(error) ?? error.stack ?? '').split('\n')
      .filter(s => /^\s*at /.test(s) && s.includes(root + sep));
    const result = {message:message.slice(0,65536), stack:[message,...frames].join('\n').slice(0,65536)};
    if (error._stepPath) result.stepPath = error._stepPath;
    for (const frame of frames) {
      const match = frame.match(/:(\d+):(\d+)\)?$/);
      if (!match) continue;
      const prefix = frame.slice(0,match.index);
      const file = [...sources.keys()].find(path => prefix.endsWith(path) || prefix.endsWith(pathToFileURL(path).href));
      if (!file || file.includes(sep + 'node_modules' + sep)) continue;
      const site = {file, line:Number(match[1]), column:Number(match[2])};
      const source = sources.get(file);
      result.location = originalLocation(file, source, site);
      result.snippet = codeFrame(source, site);
      break;
    }
    if (error.cause !== undefined) result.cause = serialize(error.cause, chain);
    return result;
  }
  function flatten(errors) {
    const result = [];
    function add(error, parents) {
      const item = serialize(error);
      if (Array.isArray(error?.errors) && error.errors.length) item.aggregate = true;
      result.push(item);
      if (!Array.isArray(error?.errors) || parents.has(error) || parents.size >= 32) return;
      parents.add(error);
      for (const child of error.errors) add(child, parents);
      parents.delete(error);
    }
    for (const error of errors) add(error, new Set());
    return result;
  }
  return {serialize, flatten, box(error, stack) {
    if (!(error instanceof Error) || boxes.has(error)) return;
    const frames = stack.split('\n').filter(line => line.includes(root + sep));
    // The first user frame is the call to test.step itself. A boxed step
    // reports its caller, while nested errors retain their own throw sites.
    boxes.set(error, frames.slice(frames.length > 1 ? 1 : 0).join('\n'));
  }};
}

export function diagnosticText(error, compact = false) {
  let text = error.message ?? error.value;
  if (error.snippet && !compact) text += '\n' + error.snippet.split('\n').map(l => ' ' + l).join('\n');
  if (error.stack?.startsWith(error.message)) text += error.stack.slice(error.message.length);
  if (error.cause) text += '\n[cause]: ' + diagnosticText(error.cause, compact);
  return text;
}
