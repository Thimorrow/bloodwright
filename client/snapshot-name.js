import { createHash } from 'node:crypto';

const counts = new WeakMap();
const sanitize = text => text.replace(/[\x00-\x2C\x2E-\x2F\x3A-\x40\x5B-\x60\x7B-\x7F]+/g, '-');

// Playwright's file name for a snapshot without an explicit name: the title
// path of the test and a counter, shortened in the middle around a hash.
export function anonymousSnapshotName(info, extension = '.png') {
  const index = (counts.get(info) ?? 0) + 1;
  counts.set(info, index);
  const title = [...info.titlePath, index].join(' ');
  if (title.length <= 100) return sanitize(title) + extension;
  const hash = '-' + createHash('sha1').update(title).digest('hex').slice(0, 5) + '-';
  const start = Math.floor((100 - hash.length) / 2);
  return sanitize(title.slice(0, start) + hash + title.slice(start + hash.length - 100)) + extension;
}
