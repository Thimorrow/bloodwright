// Process an already captured dashboard submission. No browser, page-controlled
// paths or page-provided commands are involved in the export.
import { ZipWriter } from '../client/har-zip.js';

function describe(frame) {
  const {sessionTitle, title, url, viewportWidth, viewportHeight, annotations} = frame;
  return [
    `${sessionTitle || 'session'} / ${title || 'tab'} @ ${url} (${viewportWidth}x${viewportHeight})`,
    ...annotations.map(({x, y, width, height, text}) =>
      `  { x: ${x}, y: ${y}, width: ${width}, height: ${height} }: ${text}`),
  ];
}

export async function reportAnnotations(result, response) {
  if (result?.type !== 'submitted' || !result.frames.length) {
    response.text('No annotations were submitted.');
    return;
  }
  if (result.feedback) response.text(result.feedback);
  const multi = result.frames.length > 1;
  for (const [i, frame] of result.frames.entries()) {
    const label = multi ? ' ' + (i + 1) : '';
    const suffix = multi ? '-' + (i + 1) : '';
    const [heading, ...notes] = describe(frame);
    response.text((multi ? '## Screenshot' + label + '\n' : '') + heading);
    for (const note of notes) response.text(note);
    if (frame.data) await response.result(Buffer.from(frame.data, 'base64'),
      {title:'Annotation image' + label, prefix:'annotations' + suffix, ext:'png'});
    if (frame.ariaSnapshot) await response.result(Buffer.from(frame.ariaSnapshot),
      {title:'Annotation snapshot' + label, prefix:'annotations' + suffix, ext:'yaml'});
  }
}

// Build a fresh archive on every attempt so a cancelled save can be retried.
export async function annotationArchive({frames, feedback}) {
  const zip = new ZipWriter();
  const sections = feedback ? [feedback] : [];
  for (const [index, frame] of frames.entries()) {
    const number = index + 1;
    const name = 'annotations-' + number + '.png';
    sections.push('## Screenshot ' + number, describe(frame).join('\n'));
    if (frame.data) {
      await zip.add(name, Buffer.from(frame.data, 'base64'));
      sections.push(`[Screenshot ${number}](${name})`);
    }
  }
  await zip.add('feedback.md', Buffer.from(sections.join('\n\n') + '\n'));
  return Buffer.concat([...zip.output()]);
}
