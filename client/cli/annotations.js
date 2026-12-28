// The dashboard supplies pixels and notes. Only the CLI chooses output paths.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ZipWriter } from '../har-zip.js';
import { terminalSafe } from './response.js';

const plain = text => terminalSafe(text, false).replace(/([\\`*_[\]<>!|#])/g, '\\$1').replace(/[\r\n]+/g, ' ');

export async function exportAnnotations({frames, feedback}, archive, cwd = process.cwd()) {
  if (!Array.isArray(frames) || !frames.length) throw Error('No screenshots');
  const zip = archive && new ZipWriter();
  const lines = feedback ? [plain(feedback), ''] : [];
  const stamp = randomUUID();
  if (!archive) await mkdir(join(cwd, '.playwright-cli'), {recursive:true, mode:0o700});
  for (const [index, frame] of frames.entries()) {
    const {title, url, marks, png} = frame;
    const bytes = Buffer.from(png, 'base64');
    if (bytes.length < 24 || bytes.readBigUInt64BE() !== 0x89504e470d0a1a0an) throw Error('Invalid PNG');
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
    const n = index + 1, multiple = frames.length > 1;
    const name = archive ? `annotations-${n}.png` :
      join('.playwright-cli', `annotations-${multiple ? n + '-' : ''}${stamp}.png`);
    if (archive || multiple) lines.push('## Screenshot ' + n, '');
    lines.push(`${plain(title || 'Untitled')} @ ${plain(url)} (${width}x${height})`, '');
    for (const {x, y, width:w, height:h, text} of marks) {
      if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 || x+w > width || y+h > height)
        throw Error('Invalid annotation bounds');
      lines.push(`- { x: ${x}, y: ${y}, width: ${w}, height: ${h} }: ${plain(text)}`);
    }
    const label = archive ? 'Screenshot ' + n : 'Annotation image' + (multiple ? ' ' + n : '');
    lines.push(`- [${label}](${name})`, '');
    if (archive) await zip.add(name, bytes);
    else await writeFile(join(cwd, name), bytes, {flag:'wx', mode:0o600});
  }
  const markdown = lines.join('\n');
  if (!archive) return markdown;
  await zip.add('feedback.md', Buffer.from(markdown));
  return Buffer.concat([...zip.output()]);
}
