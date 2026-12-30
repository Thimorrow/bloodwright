import { appendFileSync, lstatSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readRegular, snapshotMode, snapshotsIgnored, writeSnapshot } from './snapshot-baseline.js';
import { snapshotTarget } from './snapshot-name.js';
import { snapshotFile, snapshotTemplate } from './test-artifacts.js';

const matcher = 'toMatchAriaSnapshot';
// Generate against a template that never matches, so that the page has the
// whole assertion timeout to settle.
const impossible = '- none "Generating new baseline"';
const childModes = ['contain', 'equal', 'deep-equal'];

function readBaseline(info, name) {
  if (name !== undefined && (typeof name !== 'string' || !name)) throw TypeError('Expected an ARIA snapshot name');
  // ARIA snapshots number their unnamed baselines independently.
  const counter = info._ariaSnapshots ?? Object.defineProperty(info, '_ariaSnapshots',
    {value:{titlePath:info.titlePath, project:info.project, file:info.file}})._ariaSnapshots;
  const [file] = snapshotTarget(counter, name, '.aria.yml').parts;
  const locate = file => {
    const path = snapshotFile(info, [file, {kind:'aria'}]);
    const folder = lstatSync(dirname(path), {throwIfNoEntry:false});
    if (folder && !folder.isDirectory() && !snapshotTemplate(info, 'aria'))
      throw Error('Expected a regular snapshot directory: ' + dirname(path));
    return {path, text:readRegular(path)?.toString('utf8')};
  };
  const current = locate(file);
  if (current.text !== undefined || name !== undefined) return current;
  // Playwright before 1.51 named generated ARIA baselines .yml.
  const older = locate(file.replace(/\.aria\.yml$/, '.yml'));
  return older.text === undefined ? current : older;
}

function sourceLocation(callsite) {
  const match = /^\s*at (?:.*\()?(.+?):(\d+):(\d+)\)?$/.exec(callsite ?? '');
  if (!match) throw Error('Cannot locate the ARIA snapshot in the test source');
  const file = match[1].replace(/^async /, '');
  return {file:file.startsWith('file:') ? fileURLToPath(file) : file, line:Number(match[2]), column:Number(match[3])};
}

// Resolve the template of one assertion. Undefined means that snapshots are
// ignored. settle() stores a baseline and returns whether it did.
export function ariaBaseline(info, expected, isNot, callsite) {
  const inline = typeof expected === 'string';
  if (!inline && expected !== undefined && (!expected || typeof expected !== 'object' || Array.isArray(expected)))
    throw TypeError('Expected an ARIA template string or snapshot options');
  if (!inline) {
    for (const key of Object.keys(expected ?? {}))
      if (!['name', 'timeout', 'signal'].includes(key)) throw TypeError('Unsupported ARIA snapshot option: ' + key);
    if (!info?.file) throw Error(matcher + '() must be called during the test');
  }
  if (info && snapshotsIgnored(info)) return;
  const {path, text} = inline ? {text:expected} : readBaseline(info, expected?.name);
  // Only a runner that collects source changes can update inline templates.
  const mode = !info || (inline && !info._rebaselines) ? 'none' : snapshotMode(info);
  const missing = !text?.trim();
  const create = missing && (mode === 'missing' || mode === 'default');
  if (create && isNot) throw Error('Matchers using ".not" can\'t generate new baselines');
  if (!inline && missing && (mode === 'none' || isNot)) throw Error("A snapshot doesn't exist at " + path + '.');
  const generate = !isNot && (mode === 'all' || create);
  const children = info?.project?.expect?.toMatchAriaSnapshot?.children;
  if (children !== undefined && !childModes.includes(children))
    throw Error('Invalid expect.toMatchAriaSnapshot.children: ' + children);

  function settle(received) {
    if (isNot || !(generate || mode === 'changed')) return false;
    let message;
    if (inline) {
      appendFileSync(info._rebaselines, JSON.stringify({...sourceLocation(callsite?.()), snapshot:received}) + '\n');
      message = 'A snapshot is not provided, generating new baseline.';
    } else {
      writeSnapshot(path, received);
      const name = relative(process.cwd(), path);
      message = create ? "A snapshot doesn't exist at " + name + ', writing actual.' : 'A snapshot is generated at ' + name + '.';
    }
    if (create && mode === 'default') {
      // Create all missing baselines in one run, but have them reviewed.
      info._hasNonRetriableError = true;
      const error = Object.assign(Error(message), {matcherResult:{name:matcher, pass:false, expected:path, message}});
      throw Object.defineProperty(error, '_soft', {value:true});
    }
    if (!inline) console.log(message);
    return true;
  }
  return {
    template:generate ? impossible : text ?? '', settle,
    // A root mode in the template takes precedence over the config.
    withChildren:template => children && !/^- \/children:/m.test(template) ? '- /children: ' + children + '\n' + template : template,
  };
}
