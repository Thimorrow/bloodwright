import { createHash } from 'node:crypto';
import { extname, relative, sep } from 'node:path';

const counters = new WeakMap();
export const sanitize = text => text.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');

export function snapshotExtension(name) {
  return name.endsWith('.aria.yml') ? '.aria.yml' : extname(name);
}

export function withSuffix(name, suffix) {
  const ext = extname(name);
  return name.slice(0, name.length - ext.length) + suffix + ext;
}

// A single name is a label. An array of segments is an actual relative path.
export function sanitizeName(name) {
  const ext = snapshotExtension(name);
  return sanitize(name.slice(0, name.length - ext.length)) + ext;
}

function shorten(text, limit = 100) {
  if (text.length <= limit) return text;
  const hash = '-' + createHash('sha1').update(text).digest('hex').slice(0, 5) + '-';
  const start = Math.floor((limit - hash.length) / 2);
  return text.slice(0, start) + hash + text.slice(start + hash.length - limit);
}

// Configured projects list the spec file as the first title. Snapshot names
// do not contain it, their directory already does.
function titles(info) {
  const file = info.project?.testDir && relative(info.project.testDir, info.file);
  const first = info.titlePath[0];
  return file && (first === file || first === file.split(sep).join('/')) ? info.titlePath.slice(1) : info.titlePath;
}

export const testName = info => sanitize(shorten(titles(info).join(' ')));

function segments(name) {
  if (!name.length || Array.from(name).some(part => typeof part !== 'string' || !part.trim() ||
      /[\x00-\x1f\x7f/\\:*?"<>|]|[. ]$/.test(part)))
    throw new TypeError('Expected a snapshot filename or an array of relative path segments');
  return [...name];
}

// The name that the next unnamed assertion will use.
export const nextSnapshotName = (info, extension) =>
  sanitize(shorten([...titles(info), (counters.get(info)?.anonymous ?? 0) + 1].join(' '))) + extension;

// Baseline path and artifact label. Repeating a name reuses the baseline but
// numbers the artifacts, so an earlier result is never replaced.
export function snapshotTarget(info, name, extension = '.png') {
  if (!counters.has(info)) counters.set(info, {anonymous:0, named:new Map()});
  const counter = counters.get(info);
  if (name === undefined || name === '') {
    const title = [...titles(info), ++counter.anonymous].join(' ');
    return {parts:[sanitize(shorten(title)) + extension], label:sanitize(shorten(title, 60)) + extension};
  }
  if (typeof name !== 'string' && !Array.isArray(name))
    throw new TypeError('Expected a snapshot filename or an array of relative path segments');
  const parts = Array.isArray(name) ? segments(name) : [sanitizeName(name)];
  const label = Array.isArray(name) ? parts.join('/') : sanitizeName(shorten(name, 60));
  const index = counter.named.get(label) ?? 0;
  counter.named.set(label, index + 1);
  return {parts, label:index ? withSuffix(label, '-' + index) : label};
}
