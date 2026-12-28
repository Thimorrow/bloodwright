import { createRequire } from 'node:module';

const plain = text => text;
export const noColors = {
  enabled:false, bold:plain, red:plain, yellow:plain, green:plain, cyan:plain, gray:plain, magenta:plain,
};

// Scan only the displayed window. Keep template interpolations in the same
// color as the surrounding string, including nested template literals.
function highlight(source, colors) {
  const ts = createRequire(new URL('../bench/package.json', import.meta.url))('typescript');
  const k = ts.SyntaxKind;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  const output = [];
  let previous = '';
  let braces = 0;
  const templates = [];
  let start = 0;
  for (let kind = scanner.scan(); kind !== k.EndOfFileToken; kind = scanner.scan()) {
    if (kind === k.SlashToken && (!previous || /^(?:[=(:,!{\[]|=>|return)$/.test(previous)))
      kind = scanner.reScanSlashToken();
    if (kind === k.TemplateHead) templates.push(braces);
    if (kind === k.OpenBraceToken) ++braces;
    if (kind === k.CloseBraceToken) {
      if (templates.at(-1) === braces) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === k.TemplateTail) templates.pop();
      } else {
        --braces;
      }
    }
    const token = scanner.getTokenText();
    let paint = plain;
    if (templates.length || kind === k.TemplateTail || kind === k.NoSubstitutionTemplateLiteral || kind === k.StringLiteral)
      paint = colors.green;
    else if (kind === k.SingleLineCommentTrivia || kind === k.MultiLineCommentTrivia)
      paint = colors.gray;
    else if ([k.RegularExpressionLiteral, k.NumericLiteral, k.BigIntLiteral].includes(kind))
      paint = colors.magenta;
    else if (kind >= k.FirstKeyword && kind <= k.LastKeyword && previous !== '.' && previous !== '?.')
      paint = colors.cyan;
    else if (/^[A-Z]/.test(token) || (kind >= k.FirstPunctuation && kind <= k.LastPunctuation && !'(){}[]'.includes(token)))
      paint = colors.yellow;
    if (kind > k.LastTriviaToken) previous = token;
    if (templates.length) continue;
    const end = scanner.getTextPos();
    output.push(source.slice(start, end).split('\n').map(part => part ? paint(part) : '').join('\n'));
    start = end;
  }
  return (output.join('') + source.slice(start)).split('\n');
}

export function codeFrame(source, {line, column}, {linesAbove = 2, linesBelow = 3, colors = noColors, message} = {}) {
  const lines = source.split(/\r\n|[\r\n\u2028\u2029]/);
  const first = Math.max(1, line - linesAbove);
  const last = Math.min(lines.length, line + linesBelow);
  const width = String(last).length;
  const window = lines.slice(first - 1, last);
  const display = colors.enabled ? highlight(window.join('\n'), colors) : window;
  const marker = text => colors.red(colors.bold(text));
  const gutter = number => colors.gray(' ' + String(number).padStart(width) + ' |');
  const frame = [];
  if (message && !column) frame.push('  ' + marker(message));
  for (let n = first; n <= last; ++n) {
    const text = display[n - first];
    frame.push((n === line ? marker('>') : ' ') + gutter(n) + (text ? ' ' + text : ''));
    if (n === line && column) {
      const indent = lines[n - 1].slice(0, column - 1).replace(/[^\t]/g, ' ');
      frame.push(' ' + gutter('') + ' ' + indent + marker('^') + (message ? ' ' + marker(message) : ''));
    }
  }
  return frame.join('\n');
}
