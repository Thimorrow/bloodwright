// Trace zip parser and network formatting helpers for inline UI mode.
// Pure JS (no native binaries, no DOM dependency) so both the UI server and
// synthetic Node tests can import and verify it directly.
import { ZipArchive } from '../client/har-zip.js';

const MAX_ENTRY_BYTES = 16 << 20;

export function classifyResourceType(url, mimeType = '') {
  const mime = String(mimeType).split(';')[0].trim().toLowerCase();
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'HTML';
  if (mime === 'text/css') return 'CSS';
  if (mime === 'text/javascript' || mime === 'application/javascript' || mime === 'application/x-javascript') return 'JS';
  if (mime.startsWith('image/')) return 'Image';
  if (mime.startsWith('font/') || mime === 'application/font-woff2' || mime === 'application/font-woff') return 'Font';
  if (mime === 'application/json' || mime.endsWith('+json')) return 'Fetch';
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (/\.html?$/.test(pathname)) return 'HTML';
    if (/\.css$/.test(pathname)) return 'CSS';
    if (/\.[cm]?js$/.test(pathname)) return 'JS';
    if (/\.(png|jpe?g|gif|webp|svg|ico|avif)$/.test(pathname)) return 'Image';
    if (/\.(woff2?|ttf|otf|eot)$/.test(pathname)) return 'Font';
  } catch {
    // Non-URL string falls through to Other.
  }
  return 'Other';
}

export function extractQueryParams(url, existing = []) {
  if (Array.isArray(existing) && existing.length)
    return existing.map(p => ({ name: String(p.name ?? ''), value: String(p.value ?? '') }));
  try {
    const parsed = new URL(url);
    return [...parsed.searchParams.entries()].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

export function labelSource(ref, counters) {
  if (!ref) return '';
  if (counters.has(ref)) return counters.get(ref);
  const isApi = /^api|^request-context/i.test(ref);
  const prefix = isApi ? 'api' : 'page';
  let count = 1;
  for (const label of counters.values()) {
    if (label.startsWith(prefix + '#')) count++;
  }
  const label = `${prefix}#${count}`;
  counters.set(ref, label);
  return label;
}

function decodeResource(bytes, mimeType = '') {
  if (!bytes || !bytes.length) return { text: '', binary: false };
  const mime = String(mimeType).split(';')[0].trim().toLowerCase();
  const isText = mime.startsWith('text/') ||
    mime === 'application/json' || mime.endsWith('+json') ||
    mime === 'application/xml' || mime.endsWith('+xml') ||
    mime === 'application/javascript' || mime === 'application/x-javascript' ||
    mime === 'application/x-www-form-urlencoded';
  if (!isText && bytes.some(b => b === 0))
    return { text: '', binary: true };
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(bytes), binary: false };
}

const BLOOD_CONTENT_SENTINEL = /^__blood_content_[0-9a-f-]+_\d+$/;

export function formatSelectorForUI(selector) {
  if (!selector) return '';
  const raw = String(selector);
  if (raw.startsWith('internal:role=')) {
    const rest = raw.slice('internal:role='.length);
    const m = /^([a-z0-9-]+)(?:\[name=(["'])(.*?)\2([is])?\])?/.exec(rest);
    if (m) {
      const [, role, , name] = m;
      return name !== undefined ? `getByRole('${role}', { name: ${JSON.stringify(name)} })` : `getByRole('${role}')`;
    }
  }
  if (raw.startsWith('internal:text=')) {
    const rest = raw.slice('internal:text='.length);
    return `getByText(${JSON.stringify(rest.replace(/^["']|["'][is]?$/g, ''))})`;
  }
  if (raw.startsWith('internal:label=')) {
    const rest = raw.slice('internal:label='.length);
    return `getByLabel(${JSON.stringify(rest.replace(/^["']|["'][is]?$/g, ''))})`;
  }
  if (raw.startsWith('internal:testid=')) {
    const rest = raw.slice('internal:testid='.length);
    return `getByTestId(${JSON.stringify(rest.replace(/^\[data-testid=(.*)\]$/, '$1').replace(/^["']|["']$/g, ''))})`;
  }
  if (raw.startsWith('css=')) return `locator(${JSON.stringify(raw.slice(4))})`;
  return `locator(${JSON.stringify(raw)})`;
}

function shortNavUrl(url) {
  const str = String(url || '');
  if (!str || str === 'about:blank') return str;
  try {
    const parsed = new URL(str);
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return str;
  }
}

export function formatTraceActionSuffix(action) {
  if (!action) return '';
  const method = action.method || '';
  const params = action.params || {};
  if (method === 'goto' && params.url) return ` to "${shortNavUrl(params.url)}"`;
  if (params.selector) return ` ${formatSelectorForUI(params.selector)}`;
  return '';
}

export async function parseTraceZip(source) {
  const archive = source instanceof Buffer || source instanceof Uint8Array
    ? new ZipArchive(source)
    : await ZipArchive.open(source);
  const names = archive.names();
  const networkEntries = [];
  const traceEvents = [];
  const sourceCounters = new Map();

  const networkFiles = names.filter(n => /(^|-)trace\.network$/.test(n)).sort();
  for (const file of networkFiles) {
    const raw = (await archive.read(file, MAX_ENTRY_BYTES)).toString('utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type !== 'resource-snapshot' || !event.snapshot) continue;
      const snap = event.snapshot;
      const req = snap.request || {};
      const res = snap.response || {};
      const content = res.content || {};
      const mimeType = content.mimeType || '';
      const url = req.url || '';
      let responseBody = '';
      let responseBinary = false;
      if (content.text !== undefined) {
        responseBody = String(content.text);
      } else if (content._file && names.includes(content._file)) {
        try {
          const bytes = await archive.read(content._file, MAX_ENTRY_BYTES);
          const decoded = decodeResource(bytes, mimeType);
          responseBody = decoded.text;
          responseBinary = decoded.binary;
        } catch {
          // Ignore oversized or corrupted resource blob.
        }
      }
      const ref = snap.pageref || snap._frameref || '';
      const duration = typeof snap.time === 'number' && snap.time >= 0
        ? snap.time
        : Math.max(0, (snap.timings?.send || 0) + (snap.timings?.wait || 0) + (snap.timings?.receive || 0));
      networkEntries.push({
        url,
        method: req.method || 'GET',
        status: typeof res.status === 'number' ? res.status : 0,
        statusText: res.statusText || '',
        mimeType,
        resourceType: classifyResourceType(url, mimeType),
        startedDateTime: snap.startedDateTime || '',
        monotonicTime: snap._monotonicTime || 0,
        duration,
        source: labelSource(ref, sourceCounters),
        requestHeaders: Array.isArray(req.headers) ? req.headers.map(h => ({ name: String(h.name ?? ''), value: String(h.value ?? '') })) : [],
        responseHeaders: Array.isArray(res.headers) ? res.headers.map(h => ({ name: String(h.name ?? ''), value: String(h.value ?? '') })) : [],
        queryString: extractQueryParams(url, req.queryString),
        postData: req.postData ? {
          mimeType: String(req.postData.mimeType || ''),
          text: String(req.postData.text ?? ''),
        } : null,
        responseBody,
        responseBinary,
        responseSize: typeof content.size === 'number' ? content.size : responseBody.length,
      });
    }
  }

  const traceFiles = names.filter(n => /(^|-)trace\.trace$/.test(n)).sort();
  for (const file of traceFiles) {
    const raw = (await archive.read(file, MAX_ENTRY_BYTES)).toString('utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { traceEvents.push(JSON.parse(line)); } catch { continue; }
    }
  }

  const consoleMessages = traceEvents
    .filter(e => e.type === 'console' && !BLOOD_CONTENT_SENTINEL.test(String(e.text ?? '')))
    .map(e => ({
      messageType: e.messageType || 'log',
      text: String(e.text ?? ''),
      source: labelSource(e.pageId || '', sourceCounters) || 'page',
      location: e.location || null,
      time: e.time || 0,
    }));

  const legacyPhases = new Map();
  const actionsById = new Map();
  const actions = [];
  for (const e of traceEvents) {
    if (e.beforeSnapshot) legacyPhases.set(e.beforeSnapshot, 'before');
    if (e.inputSnapshot) legacyPhases.set(e.inputSnapshot, 'action');
    if (e.afterSnapshot) legacyPhases.set(e.afterSnapshot, 'after');
    if (e.type === 'before' && e.callId) {
      const action = {
        callId: e.callId,
        parentId: e.parentId || '',
        method: e.method || '',
        className: e.class || '',
        title: e.title || '',
        params: e.params || {},
        pageId: e.pageId || '',
        startTime: e.startTime || 0,
        endTime: null,
        log: [],
        error: null,
      };
      action.suffix = formatTraceActionSuffix(action);
      actionsById.set(e.callId, action);
      actions.push(action);
    } else if (e.type === 'log' && actionsById.has(e.callId)) {
      actionsById.get(e.callId).log.push({ time: e.time, message: String(e.message ?? '') });
    } else if (e.type === 'after' && e.callId && actionsById.has(e.callId)) {
      const action = actionsById.get(e.callId);
      action.endTime = e.endTime ?? null;
      action.error = e.error ?? null;
      if (Object.hasOwn(e, 'result')) action.result = e.result;
    }
  }

  const snapshots = traceEvents
    .filter(e => e.type === 'frame-snapshot' && e.snapshot?.html)
    .map(e => ({
      callId: e.snapshot.callId || '',
      phase: e.snapshot.phase || legacyPhases.get(e.snapshot.snapshotName) ||
        /^(before|action|after)@/.exec(e.snapshot.snapshotName)?.[1] || 'after',
      frameId: e.snapshot.frameId,
      pageId: e.snapshot.pageId,
      isMainFrame: e.snapshot.isMainFrame !== false,
      frameUrl: e.snapshot.frameUrl,
      viewport: e.snapshot.viewport,
      doctype: e.snapshot.doctype,
      html: e.snapshot.html,
    }));

  const context = traceEvents.find(event => event.type === 'context-options');
  const viewport = context?.options?.viewport ?? snapshots.find(s => s.isMainFrame)?.viewport;
  const start = context?.monotonicTime ?? actions[0]?.startTime ?? 0;
  const end = actions.reduce((latest, action) => Math.max(latest, action.endTime ?? action.startTime), start);
  const metadata = {
    'start time': context?.wallTime,
    duration: actions.length ? Math.round(end - start) + 'ms' : undefined,
    engine: context?.browserName,
    platform: context?.platform,
    'playwright version': context?.playwrightVersion,
    baseURL: context?.options?.baseURL,
    width: viewport?.width,
    height: viewport?.height,
    pages: new Set(traceEvents.map(e => e.pageId || e.snapshot?.pageId).filter(Boolean)).size,
    actions: actions.length,
    events: traceEvents.filter(e => e.type === 'event').length,
  };
  return { network: networkEntries, console: consoleMessages, snapshots, actions, metadata, events: traceEvents };
}

// Lossless JSON pretty-printer that preserves exact number tokens (bigints,
// trailing decimals like 1.0, exponents like 1e3) without going through float64.
export function formatJsonPreservingNumbers(text) {
  const input = String(text);
  let i = 0;
  const n = input.length;
  const ws = () => { while (i < n && (input[i] === ' ' || input[i] === '\t' || input[i] === '\r' || input[i] === '\n')) i++; };

  function readString() {
    if (input[i] !== '"') throw Error('Expected string');
    const start = i++;
    while (i < n) {
      const ch = input[i++];
      if (ch === '\\') {
        if (i >= n) throw Error('Unterminated escape');
        const esc = input[i++];
        if (esc === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(input.slice(i, i + 4))) throw Error('Invalid unicode escape');
          i += 4;
        } else if (!'"\\/bfnrt'.includes(esc)) {
          throw Error('Invalid escape');
        }
      } else if (ch === '"') {
        return input.slice(start, i);
      } else if (ch.charCodeAt(0) < 0x20) {
        throw Error('Control character in string');
      }
    }
    throw Error('Unterminated string');
  }

  function readNumber() {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(i));
    if (!match) throw Error('Invalid number');
    i += match[0].length;
    return match[0];
  }

  function formatValue(depth) {
    ws();
    if (i >= n) throw Error('Unexpected end of JSON');
    const ch = input[i];
    const pad = '  '.repeat(depth);
    const inner = '  '.repeat(depth + 1);
    if (ch === '{') {
      i++;
      ws();
      if (input[i] === '}') { i++; return '{}'; }
      const entries = [];
      for (;;) {
        ws();
        const key = readString();
        ws();
        if (input[i] !== ':') throw Error('Expected colon');
        i++;
        const value = formatValue(depth + 1);
        entries.push(`${inner}${key}: ${value}`);
        ws();
        if (input[i] === ',') { i++; continue; }
        if (input[i] === '}') { i++; break; }
        throw Error('Expected comma or closing brace');
      }
      return `{\n${entries.join(',\n')}\n${pad}}`;
    }
    if (ch === '[') {
      i++;
      ws();
      if (input[i] === ']') { i++; return '[]'; }
      const items = [];
      for (;;) {
        items.push(`${inner}${formatValue(depth + 1)}`);
        ws();
        if (input[i] === ',') { i++; continue; }
        if (input[i] === ']') { i++; break; }
        throw Error('Expected comma or closing bracket');
      }
      return `[\n${items.join(',\n')}\n${pad}]`;
    }
    if (ch === '"') return readString();
    if (ch === 't' && input.startsWith('true', i)) { i += 4; return 'true'; }
    if (ch === 'f' && input.startsWith('false', i)) { i += 5; return 'false'; }
    if (ch === 'n' && input.startsWith('null', i)) { i += 4; return 'null'; }
    if (ch === '-' || (ch >= '0' && ch <= '9')) return readNumber();
    throw Error('Unexpected token');
  }

  try {
    const formatted = formatValue(0);
    ws();
    if (i !== n) throw Error('Trailing content');
    return { formatted, ok: true };
  } catch {
    return { formatted: input, ok: false };
  }
}

export function formatXml(text) {
  const input = String(text).trim();
  const tokens = input.match(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[^>]+>|[^<]+/g);
  if (!tokens) return { formatted: input, ok: false };
  const lines = [];
  let depth = 0;
  const pad = d => '    '.repeat(Math.max(0, d));
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.trim()) continue;
    if (tok.startsWith('<?') || tok.startsWith('<!--') || tok.startsWith('<![CDATA[')) {
      lines.push(pad(depth) + tok.trim());
    } else if (tok.startsWith('</')) {
      depth--;
      lines.push(pad(depth) + tok.trim());
    } else if (tok.startsWith('<') && tok.endsWith('/>')) {
      lines.push(pad(depth) + tok.trim());
    } else if (tok.startsWith('<')) {
      // Inline <tag>text</tag> when immediately followed by text + matching closing tag.
      const openName = /^<([^\s/>]+)/.exec(tok)?.[1];
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      if (next && !next.startsWith('<') && after && after === `</${openName}>`) {
        lines.push(pad(depth) + tok + next + after);
        i += 2;
      } else {
        lines.push(pad(depth) + tok.trim());
        depth++;
      }
    } else {
      lines.push(pad(depth) + tok.trim());
    }
  }
  return { formatted: lines.join('\n'), ok: depth === 0 };
}

export function formatRequestAsCurl(entry) {
  const escapeSingle = s => String(s).replace(/'/g, "'\\''");
  const lines = [`curl '${escapeSingle(entry.url)}'`];
  if (entry.method && entry.method !== 'GET')
    lines.push(`  -X '${escapeSingle(entry.method)}'`);
  for (const h of entry.requestHeaders || []) {
    if (h.name.startsWith(':')) continue;
    lines.push(`  -H '${escapeSingle(h.name)}: ${escapeSingle(h.value)}'`);
  }
  if (entry.postData?.text)
    lines.push(`  --data-raw '${escapeSingle(entry.postData.text)}'`);
  return lines.join(' \\\n');
}

export function formatRequestAsFetch(entry) {
  const headers = {};
  for (const h of entry.requestHeaders || []) {
    if (h.name.startsWith(':')) continue;
    headers[h.name] = h.value;
  }
  const init = {
    headers,
    ...(entry.postData?.text ? { body: entry.postData.text } : {}),
    method: entry.method || 'GET',
  };
  return `fetch(${JSON.stringify(entry.url)}, ${JSON.stringify(init, null, 2)});`;
}

export function formatRequestAsPlaywright(entry) {
  const method = String(entry.method || 'GET').toLowerCase();
  const lines = [`await page.request.${method}('${String(entry.url).replace(/'/g, "\\'")}', {`];
  const headers = (entry.requestHeaders || []).filter(h => !h.name.startsWith(':'));
  if (headers.length) {
    lines.push('  headers: {');
    for (const h of headers)
      lines.push(`    '${h.name.replace(/'/g, "\\'")}': '${h.value.replace(/'/g, "\\'")}',`);
    lines.push('  },');
  }
  if (entry.postData?.text)
    lines.push(`  data: '${entry.postData.text.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}',`);
  lines.push('});');
  return lines.join('\n');
}
