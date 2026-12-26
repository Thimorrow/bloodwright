// Turn ARIA snapshots collected by test workers into source changes.
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { diff } from 'node:util';
import { writeSnapshot } from './snapshot-baseline.js';

export const sourceMethods = ['patch', 'overwrite', '3way'];
const matcher = 'toMatchAriaSnapshot';
const context = 3;
const splitLines = text => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const escapeTemplate = text => text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');

function skipSpace(source, at) {
  const space = /(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/y;
  space.lastIndex = at;
  space.exec(source);
  return space.lastIndex;
}

// The matcher's own position anchors the change. Never search for similar text.
function literalRange(source, {line, column}) {
  let at = column - 1;
  for (let n = 1, from = 0; n < line; ++n) {
    const end = source.indexOf('\n', from);
    if (end < 0) return;
    at += end + 1 - from;
    from = end + 1;
  }
  if (!source.startsWith(matcher, at)) return;
  at = skipSpace(source, at + matcher.length);
  if (source[at] !== '(') return;
  const start = skipSpace(source, at + 1);
  const quote = source[start];
  if (!['"', "'", '`'].includes(quote)) return;
  for (let end = start + 1; end < source.length; ++end) {
    if (source[end] === '\\') ++end;
    else if (source[end] === quote) return {start, end:end + 1};
    // Replacing an expression would drop code from the test.
    else if (quote === '`' && source.startsWith('${', end)) return;
  }
}

// Alternating unchanged lines and changes, with deletions before additions.
function changeBlocks(before, after) {
  const blocks = [];
  for (const [kind, line] of diff(splitLines(before), splitLines(after))) {
    let last = blocks.at(-1);
    if (!last || !!last.same !== (kind === 0)) blocks.push(last = kind === 0 ? {same:[]} : {removed:[], added:[]});
    (kind === 0 ? last.same : kind === 1 ? last.removed : last.added).push(line);
  }
  return blocks;
}

export function createPatch(file, before, after) {
  const name = file.split(sep).join('/');
  const blocks = changeBlocks(before, after);
  const hunks = [];
  let hunk, oldLine = 1, newLine = 1;
  const print = (mark, lines) => lines.map(line => mark + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'));
  const keep = lines => {
    hunk.text.push(...print(' ', lines));
    hunk.before += lines.length;
    hunk.after += lines.length;
  };
  for (const [i, {same, removed, added}] of blocks.entries()) {
    if (same) {
      const last = i === blocks.length - 1;
      if (hunk && !last && same.length <= 2 * context) keep(same);
      else {
        if (hunk) keep(same.slice(0, context));
        hunk = undefined;
      }
      oldLine += same.length;
      newLine += same.length;
      continue;
    }
    if (!hunk) {
      const lead = blocks[i - 1]?.same.slice(-context) ?? [];
      hunks.push(hunk = {oldStart:oldLine - lead.length, newStart:newLine - lead.length, before:0, after:0, text:[]});
      keep(lead);
    }
    hunk.text.push(...print('-', removed), ...print('+', added));
    hunk.before += removed.length;
    hunk.after += added.length;
    oldLine += removed.length;
    newLine += added.length;
  }
  const range = (start, count) => (count ? start : start - 1) + ',' + count;
  return ['diff --git a/' + name + ' b/' + name + '\n', '--- a/' + name + '\n', '+++ b/' + name + '\n',
    ...hunks.flatMap(h => ['@@ -' + range(h.oldStart, h.before) + ' +' + range(h.newStart, h.after) + ' @@\n', ...h.text])].join('');
}

function withConflicts(before, after) {
  const print = lines => lines.map(line => line.endsWith('\n') ? line : line + '\n');
  return changeBlocks(before, after).flatMap(({same, removed, added}) => same ??
    ['<<<<<<< HEAD\n', ...print(removed), '=======\n', ...print(added), '>>>>>>> SNAPSHOT\n']).join('');
}

function gitRoot(dir) {
  for (let folder = dir; ; folder = dirname(folder)) {
    if (lstatSync(join(folder, '.git'), {throwIfNoEntry:false})?.isDirectory()) return folder;
    if (folder === dirname(folder)) return;
  }
}

// safe() resolves a path and rejects everything outside the project.
export function applyRebaselines(journal, {method, outputDir, cwd, safe}) {
  const byFile = new Map(), errors = [];
  if (!existsSync(journal)) return {output:'', errors};
  for (const line of readFileSync(journal, 'utf8').split('\n')) {
    if (!line) continue;
    const item = JSON.parse(line);
    const file = safe(item.file);
    if (!byFile.has(file)) byFile.set(file, new Map());
    // Projects and retries can repeat an assertion. Change it only once.
    const sites = byFile.get(file), key = item.line + ':' + item.column;
    if (!sites.has(key)) sites.set(key, item);
  }
  const files = [], patches = [];
  for (const file of [...byFile.keys()].sort()) {
    const source = readFileSync(file, 'utf8');
    const lines = source.split('\n');
    const changes = [];
    for (const site of byFile.get(file).values()) {
      const range = literalRange(source, site);
      if (!range) {
        errors.push('Cannot update the ARIA snapshot at ' + relative(cwd, file) + ':' + site.line + ':' + site.column +
          ': expected a string literal');
        continue;
      }
      const indent = lines[site.line - 1].match(/^\s*/)[0];
      const text = escapeTemplate(site.snapshot).split('\n').map(line => indent + '  ' + line).join('\n');
      changes.push({...range, text:'`\n' + text + '\n' + indent + '`'});
    }
    let result = source;
    for (const {start, end, text} of changes.sort((a, b) => b.start - a.start))
      result = result.slice(0, start) + text + result.slice(end);
    if (result === source) continue;
    files.push('  ' + relative(cwd, file));
    if (method === 'patch') patches.push(createPatch(relative(gitRoot(dirname(file)) ?? cwd, file), source, result));
    else writeSnapshot(file, method === '3way' ? withConflicts(source, result) : result);
  }
  if (!files.length) return {output:'', errors};
  let output = '\nNew baselines created for:\n\n' + files.join('\n') + '\n';
  if (method === 'patch') {
    const path = safe(join(outputDir, 'rebaselines.patch'));
    mkdirSync(dirname(path), {recursive:true});
    writeSnapshot(path, patches.join('\n'));
    output += '\n  git apply ' + relative(cwd, path) + '\n';
  }
  return {output, errors};
}
