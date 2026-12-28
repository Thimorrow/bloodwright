import { createSnapshotView } from './reference-ui-snapshot.mjs';
import { createActionView } from './reference-ui-actions.mjs';

// Inline UI mode page and cross-origin trace viewer document.
// Serialized client functions must not reference anything outside their own
// bodies. Report and trace strings only reach the DOM through textContent,
// attributes and form values (never innerHTML).

// Moves the command line options which the inline runner only takes as
// parameters. The returned arguments are passed through.
export function uiArguments(args = [], params = {}) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const [, name, value] = /^--(grep|grep-invert|output|tsconfig)(?:=(.*))?$/s.exec(args[i]) ?? [];
    if (name) params[name] = value ?? args[++i];
    else if (args[i] === '--ignore-snapshots') params['ignore-snapshots'] = true;
    else rest.push(args[i]);
  }
  return rest;
}

const styles = `
  :root { color-scheme: light; --bg:#fff; --fg:#222; --line:#ddd; --sel:#cce5ff; --dim:#777; }
  :root[data-theme=dark] { color-scheme: dark; --bg:#1e1e1e; --fg:#ddd; --line:#444; --sel:#094771; --dim:#999; }
  body { margin:0; font:13px sans-serif; background:var(--bg); color:var(--fg); display:flex; height:100vh; }
  [hidden] { display:none !important; }
  aside { width:420px; border-right:1px solid var(--line); display:flex; flex-direction:column; min-height:0; }
  main { flex:1; display:flex; flex-direction:column; min-width:0; position:relative; }
  .bar { display:flex; gap:4px; padding:4px; align-items:center; border-bottom:1px solid var(--line); flex-wrap:wrap; }
  input[type=search] { flex:1; min-width:0; }
  .filter-summary { display:block; width:100%; text-align:left; background:none; border:0; color:inherit; cursor:pointer; padding:4px; }
  .filters { padding:0 8px 4px; }
  .filter-entry { display:block; }
  #tree { flex:1; overflow:auto; outline:none; }
  .tree-view-entry { display:flex; align-items:center; gap:4px; height:22px; white-space:nowrap; cursor:pointer; user-select:none; }
  [aria-selected=true] > .tree-view-entry { background:var(--sel); }
  .tree-view-indent { width:12px; flex:none; }
  .codicon { display:inline-block; width:14px; flex:none; text-align:center; font-style:normal; }
  .codicon-chevron-right::before { content:"\\25BA"; font-size:9px; }
  .codicon-chevron-down::before { content:"\\25BC"; font-size:9px; }
  .codicon-circle-outline::before { content:"\\25EF"; }
  .codicon-circle-slash::before { content:"\\2298"; }
  .codicon-check::before { content:"\\2713"; color:#2a9d3a; }
  .codicon-error::before { content:"\\2717"; color:#d33; }
  .codicon-loading::before { content:"\\21BB"; }
  .codicon-clock::before { content:"\\25F7"; }
  .ui-mode-tree-item-title { flex:1; display:flex; overflow:hidden; }
  .tag:first-of-type { margin-left:auto; }
  .tag { margin-left:4px; padding:0 4px; border:1px solid var(--line); border-radius:8px; font-size:11px; }
  .ui-mode-tree-item-time { color:var(--dim); }
  .actions { display:none; gap:2px; }
  .tree-view-entry:hover .actions, [aria-selected=true] > .tree-view-entry .actions { display:flex; }
  .actions:has(.toggled) { display:flex; }
  .eye { outline:none; }
  [aria-selected=true] > .tree-view-entry .eye.toggled { color:white; background:#1262ae; outline:1px solid white; }
  button, input, select { font:inherit; border:1px solid var(--line); background:var(--bg); color:inherit; border-radius:4px; padding:4px 7px; }
  button { cursor:pointer; }
  button:hover, summary:hover { background:var(--sel); }
  button:disabled { opacity:.58; cursor:default; }
  #run-all, #watch-all[aria-pressed=true] { color:white; background:#1262ae; border-color:#1262ae; }
  .bar, summary, .filter-summary { padding:8px; }
  summary { cursor:pointer; border-top:1px solid var(--line); }
  input[type=search] { padding:6px 9px; }
  .tree-view-entry { height:28px; padding:0 6px; }
  .tree-view-entry:hover { background:color-mix(in srgb,var(--sel) 55%,var(--bg)); }
  .actions button { padding:1px 5px; background:transparent; border-color:transparent; }
  #status { padding:4px 8px; border-bottom:1px solid var(--line); }
  #output { flex:1; overflow:auto; padding:8px; }
  #output-text { margin:0; white-space:pre-wrap; }
  #project-filters ul { list-style:none; margin:0; padding:0; }
  #disconnected { position:fixed; inset:0; background:rgba(0,0,0,.55); display:flex; align-items:center; justify-content:center; z-index:100; }
  #disconnected .card { background:var(--bg); color:var(--fg); border:1px solid var(--line); border-radius:8px; padding:20px 24px; text-align:center; }
  #disconnected a { color:#1262ae; margin-left:8px; }
`;

// Self-contained renderer for the trace viewer document. Works both directly
// against a same-origin iframe document and inside the cross-origin trace
// viewer page driven by postMessage.
export function createTraceRenderer(doc, callbacks) {
  const make = (tag, props = {}, ...children) => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null) continue;
      if (key.startsWith('on')) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  };
  const uiState = {
    tab: 'source',
    netFilter: '',
    netTypes: new Set(),
    netSelectedUrl: null,
    netSelectedIndex: -1,
    netDetailTab: 'headers',
    netPretty: true,
    netSections: new Map(),
    snapshotPhase: 'after',
    selectedStepByTest: new Map(),
    manualStepByTest: new Map(),
    expandedStepsByTest: new Map(),
    filteredStepByTest: new Map(),
    actionFilters: { network: false, getters: false, config: false },
    actionFiltersOpen: false,
    lastTestId: null,
  };

  const chromiumDiag = /^\[(?:\d+:\d+:)?\d{4}\/\d{6}\.\d+:(?:ERROR|WARNING|INFO):[^\]\n]+\] [^\n]*$/;
  const bloodSentinel = /^__blood_content_[0-9a-f-]+_\d+$/;

  function sanitizeConsoleStyle(raw) {
    const out = [];
    for (const part of String(raw || '').split(';')) {
      const idx = part.indexOf(':');
      if (idx <= 0) continue;
      const prop = part.slice(0, idx).trim().toLowerCase();
      const val = part.slice(idx + 1).trim();
      if (!val || /url\s*\(|expression\s*\(/i.test(val)) continue;
      if (prop === 'color' || prop === 'font-weight' || prop === 'font-style' || prop === 'background-color') {
        out.push(prop + ':' + val);
      } else if (prop === 'text-decoration') {
        const tokens = val.split(/\s+/);
        for (const tok of tokens) {
          if (/^(solid|double|dotted|dashed|wavy)$/.test(tok)) out.push('text-decoration-style:' + tok);
          else if (/^[a-z]+$|^#[0-9a-f]{3,8}$|^rgb/i.test(tok) && tok !== 'underline' && tok !== 'none' && tok !== 'overline' && tok !== 'line-through')
            out.push('text-decoration-color:' + tok);
        }
        out.push('text-decoration-line:none');
      }
    }
    return out.join(';');
  }

  function appendConsoleText(container, raw, allowPercentC) {
    const text = String(raw).replace(/\n$/, '');
    if (!allowPercentC || !text.includes('%c')) {
      appendAnsi(container, text);
      return;
    }
    // Extract trailing style tokens from CDP-joined string when present.
    const parts = text.split('%c');
    const styleCount = parts.length - 1;
    let tail = parts[parts.length - 1];
    const stylesList = [];
    // Simple match for style chunks separated by spaces at the end (matches common DevTools strings).
    const styleMatch = /^(.*?)\s+((?:(?:font-weight|color|outline|background-color|text-decoration)[^]*))$/.exec(tail);
    if (styleCount > 0 && styleMatch) {
      parts[parts.length - 1] = styleMatch[1];
      const rawStyles = styleMatch[2];
      // Split on transitions between style specs when double-space marks empty style slot.
      for (const seg of rawStyles.split(/(\s{2,})/)) {
        if (seg.trim()) stylesList.push(seg.trim());
        else for (let i = 1; i < seg.length; ++i) stylesList.push('');
      }
    }
    container.append(parts[0]);
    for (let i = 1; i < parts.length; i++) {
      const css = sanitizeConsoleStyle(stylesList[i - 1] || '');
      container.append(css ? make('span', { style: css }, parts[i]) : parts[i]);
    }
  }

  function stripAnsi(raw) {
    return String(raw).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\n$/, '');
  }

  function stepMatchesAction(stepTitle, action) {
    if (!stepTitle || !action) return false;
    const t = String(stepTitle);
    const m = String(action.method || '');
    if (t === 'Click' && m === 'click') return true;
    if (t === 'Double click' && m === 'dblclick') return true;
    if (t === 'Fill' && m === 'fill') return true;
    if (t === 'Navigate' && m === 'goto') return true;
    if (t === 'Type' && m === 'type') return true;
    if (t === 'Press' && m === 'press') return true;
    if (t === 'Check' && m === 'check') return true;
    if (t === 'Uncheck' && m === 'uncheck') return true;
    if (t === 'Hover' && m === 'hover') return true;
    if (t === 'Select option' && m === 'selectOption') return true;
    if (t === 'Set content' && m === 'setContent') return true;
    if (t === 'Evaluate' && (m === 'evaluateExpression' || m === 'evaluate')) return true;
    if (t.startsWith('Expect "') && m === 'expect' &&
        !/^Expect "(?:not )?(?:toBe|toEqual|toStrictEqual|toContain|toMatch|toBeTruthy|toBeFalsy|toBeNull|toBeUndefined|toHaveLength|toBeGreaterThan|toBeLessThan)"/.test(t))
      return true;
    return false;
  }

  function formatSingleLineTitle(title) {
    return String(title || '').replace(/\r?\n/g, '\\n');
  }

  const ansiColors = {
    30: 'rgb(0, 0, 0)',
    31: 'rgb(205, 49, 49)',
    32: 'rgb(0, 188, 0)',
    33: 'rgb(148, 152, 0)',
    34: 'rgb(4, 81, 165)',
    35: 'rgb(188, 5, 188)',
    36: 'rgb(5, 152, 188)',
    37: 'rgb(229, 229, 229)',
  };

  function appendAnsi(container, raw) {
    const text = String(raw).replace(/\n$/, '');
    const pattern = /\x1b\[([0-9;]*)m/g;
    let last = 0;
    let color = null;
    for (const match of text.matchAll(pattern)) {
      if (match.index > last) {
        const chunk = text.slice(last, match.index);
        container.append(color ? make('span', { style: 'color:' + color }, chunk) : chunk);
      }
      const codes = (match[1] || '0').split(';').map(Number);
      for (const code of codes) {
        if (code === 0 || code === 39) color = null;
        else if (ansiColors[code]) color = ansiColors[code];
      }
      last = match.index + match[0].length;
    }
    if (last < text.length) {
      const chunk = text.slice(last);
      container.append(color ? make('span', { style: 'color:' + color }, chunk) : chunk);
    }
  }

  function formatJson(text) {
    const input = String(text);
    let i = 0;
    const n = input.length;
    const ws = () => { while (i < n && (input[i] === ' ' || input[i] === '\t' || input[i] === '\r' || input[i] === '\n')) i++; };
    function readString() {
      if (input[i] !== '"') throw Error('str');
      const start = i++;
      while (i < n) {
        const ch = input[i++];
        if (ch === '\\') {
          if (i >= n) throw Error('esc');
          const esc = input[i++];
          if (esc === 'u') {
            if (!/^[0-9a-fA-F]{4}$/.test(input.slice(i, i + 4))) throw Error('u');
            i += 4;
          } else if (!'"\\/bfnrt'.includes(esc)) throw Error('esc');
        } else if (ch === '"') return input.slice(start, i);
        else if (ch.charCodeAt(0) < 0x20) throw Error('ctrl');
      }
      throw Error('unterm');
    }
    function readNumber() {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(i));
      if (!match) throw Error('num');
      i += match[0].length;
      return match[0];
    }
    function value(depth) {
      ws();
      if (i >= n) throw Error('eof');
      const ch = input[i];
      const pad = '  '.repeat(depth);
      const inner = '  '.repeat(depth + 1);
      if (ch === '{') {
        i++; ws();
        if (input[i] === '}') { i++; return '{}'; }
        const entries = [];
        for (;;) {
          ws(); const key = readString(); ws();
          if (input[i] !== ':') throw Error(':');
          i++;
          entries.push(inner + key + ': ' + value(depth + 1));
          ws();
          if (input[i] === ',') { i++; continue; }
          if (input[i] === '}') { i++; break; }
          throw Error('}');
        }
        return '{\n' + entries.join(',\n') + '\n' + pad + '}';
      }
      if (ch === '[') {
        i++; ws();
        if (input[i] === ']') { i++; return '[]'; }
        const items = [];
        for (;;) {
          items.push(inner + value(depth + 1));
          ws();
          if (input[i] === ',') { i++; continue; }
          if (input[i] === ']') { i++; break; }
          throw Error(']');
        }
        return '[\n' + items.join(',\n') + '\n' + pad + ']';
      }
      if (ch === '"') return readString();
      if (ch === 't' && input.startsWith('true', i)) { i += 4; return 'true'; }
      if (ch === 'f' && input.startsWith('false', i)) { i += 5; return 'false'; }
      if (ch === 'n' && input.startsWith('null', i)) { i += 4; return 'null'; }
      if (ch === '-' || (ch >= '0' && ch <= '9')) return readNumber();
      throw Error('tok');
    }
    try {
      const formatted = value(0);
      ws();
      if (i !== n) throw Error('tail');
      return { formatted, ok: true };
    } catch {
      return { formatted: input, ok: false };
    }
  }

  function formatXml(text) {
    const input = String(text).trim();
    const tokens = input.match(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[^>]+>|[^<]+/g);
    if (!tokens) return { formatted: input, ok: false };
    const lines = [];
    let depth = 0;
    const pad = d => '    '.repeat(Math.max(0, d));
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok.trim()) continue;
      if (tok.startsWith('<?') || tok.startsWith('<!--') || tok.startsWith('<![CDATA[')) lines.push(pad(depth) + tok.trim());
      else if (tok.startsWith('</')) { depth--; lines.push(pad(depth) + tok.trim()); }
      else if (tok.startsWith('<') && tok.endsWith('/>')) lines.push(pad(depth) + tok.trim());
      else if (tok.startsWith('<')) {
        const name = /^<([^\s/>]+)/.exec(tok)?.[1];
        const next = tokens[i + 1];
        const after = tokens[i + 2];
        if (next && !next.startsWith('<') && after === '</' + name + '>') {
          lines.push(pad(depth) + tok + next + after);
          i += 2;
        } else {
          lines.push(pad(depth) + tok.trim());
          depth++;
        }
      } else lines.push(pad(depth) + tok.trim());
    }
    return { formatted: lines.join('\n'), ok: depth === 0 };
  }

  function prettyBody(text, mimeType) {
    const mime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    const trimmed = String(text || '').trim();
    if (mime === 'application/json' || mime.endsWith('+json') ||
        ((!mime || mime === 'x-unknown' || mime === 'text/plain') && (trimmed.startsWith('{') || trimmed.startsWith('['))))
      return formatJson(text);
    if (mime === 'application/xml' || mime === 'text/xml' || mime.endsWith('+xml') || trimmed.startsWith('<?xml'))
      return formatXml(text);
    return { formatted: String(text || ''), ok: true };
  }

  function copyButton(text) {
    return make('button', { type: 'button', 'aria-label': 'Copy', title: 'Copy', class: 'copy-value',
      onclick: async event => {
        const button = event.currentTarget;
        try {
          await doc.defaultView.navigator.clipboard.writeText(String(text));
          button.title = 'Copied';
        } catch { button.title = 'Unable to copy'; }
      },
    });
  }

  function codeMirrorView(text) {
    const box = make('div', { class: 'CodeMirror-code' });
    for (const line of String(text).split('\n'))
      box.append(make('div', { class: 'CodeMirror-line' }, line));
    return box;
  }

  function shortUrl(url) {
    try {
      const parsed = new URL(url);
      const parts = parsed.pathname.split('/').filter(Boolean);
      return (parts.at(-1) || '/') + parsed.search;
    } catch {
      return url;
    }
  }

  function asCurl(entry) {
    const esc = s => String(s).replace(/'/g, "'\\''");
    const lines = ["curl '" + esc(entry.url) + "'"];
    if (entry.method && entry.method !== 'GET') lines.push("  -X '" + esc(entry.method) + "'");
    for (const h of entry.requestHeaders || []) {
      if (h.name.startsWith(':')) continue;
      lines.push("  -H '" + esc(h.name) + ': ' + esc(h.value) + "'");
    }
    if (entry.postData?.text) lines.push("  --data-raw '" + esc(entry.postData.text) + "'");
    return lines.join(' \\\n');
  }

  function asFetch(entry) {
    const headers = {};
    for (const h of entry.requestHeaders || []) if (!h.name.startsWith(':')) headers[h.name] = h.value;
    const init = { headers, ...(entry.postData?.text ? { body: entry.postData.text } : {}), method: entry.method || 'GET' };
    return 'fetch(' + JSON.stringify(entry.url) + ', ' + JSON.stringify(init, null, 2) + ');';
  }

  function asPlaywright(entry) {
    const method = String(entry.method || 'GET').toLowerCase();
    const lines = ["await page.request." + method + "('" + String(entry.url).replace(/'/g, "\\'") + "', {"];
    const headers = (entry.requestHeaders || []).filter(h => !h.name.startsWith(':'));
    if (headers.length) {
      lines.push('  headers: {');
      for (const h of headers) lines.push("    '" + h.name.replace(/'/g, "\\'") + "': '" + h.value.replace(/'/g, "\\'") + "',");
      lines.push('  },');
    }
    if (entry.postData?.text) lines.push("  data: '" + entry.postData.text.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "',");
    lines.push('});');
    return lines.join('\n');
  }

  function render(payload) {
    if (!doc?.body) return;
    const { test, running, sourceText, fixtureOrigin, canOpen, traceData } = payload || {};
    const traceActions = traceData?.actions ?? [];
    const detail = createActionView(make, traceActions, copyButton);
    const traceOnly = !payload?.result?.steps?.length && traceActions.length > 0;
    const result = traceOnly ? { ...payload.result, steps: detail.steps() } : payload?.result;
    if (traceOnly && uiState.lastTestId === null) uiState.tab = 'call';
    const testKey = test?.id ?? '__none__';
    if (testKey !== uiState.lastTestId) {
      uiState.lastTestId = testKey;
      uiState.netSelectedIndex = -1;
      uiState.netSelectedUrl = null;
      uiState.snapshotPhase = traceOnly ? 'action' : 'after';
    }
    const style = doc.createElement('style');
    style.textContent = [
      'body{margin:0;color:#242830;font:13px system-ui}',
      '[hidden]{display:none !important}',
      'button{border:1px solid #ccd3de;border-radius:4px;background:white;padding:4px 7px;color:#234669;cursor:pointer}',
      'button.active,button[aria-pressed=true],button[aria-selected=true]{background:#1262ae;color:white;border-color:#1262ae}',
      'section,[role=tree]{padding:14px 16px;border-bottom:1px solid #dde3eb}',
      '[role=tree]{color:#5e6876;background:#f7f9fc}',
      'pre{font:13px/1.8 ui-monospace,monospace;overflow:auto}',
      'pre span.ln{display:inline-block;color:#667085;min-width:3ch;text-align:right;padding-right:14px;user-select:none}',
      '.source-line-running{background:#e5f1ff}',
      '.codicon{display:inline-block;width:14px;flex:none;text-align:center;font-style:normal;cursor:pointer}',
      '.codicon-chevron-right::before{content:"\\25BA";font-size:9px}',
      '.codicon-chevron-down::before{content:"\\25BC";font-size:9px}',
      '.codicon-loading::before{content:"\\21BB"}',
      '.action-skipped{display:inline-block;margin-left:4px;color:#667085;font-size:11px}',
      '.action-filters{display:flex;gap:8px;flex-wrap:wrap;padding:6px 12px;border-bottom:1px solid #dde3eb;background:#f7f9fc}',
      '.setting{display:inline-flex;align-items:center;gap:4px;cursor:pointer}',
      '.copy-value{margin-left:6px;padding:1px 5px}',
      '.copy-value::before{content:"⧉"}',
      '.call-line{overflow-wrap:anywhere;white-space:pre-wrap}',
      '.action-row{display:flex;align-items:center;gap:4px;padding:2px 4px;cursor:pointer}',
      '[role=treeitem][aria-selected=true] > .action-row{background:#cce5ff;font-weight:500}',
      '[role=group]{padding-left:16px}',
      '.net-bar{display:flex;gap:4px;align-items:center;flex-wrap:wrap;margin-bottom:8px}',
      '.net-bar input{flex:1;min-width:120px;border:1px solid #ccd3de;border-radius:4px;padding:4px 7px}',
      '.net-row{display:flex;gap:8px;padding:4px 6px;cursor:pointer;border-bottom:1px solid #eef1f5;font:12px ui-monospace,monospace}',
      '.net-row[aria-selected=true]{background:#cce5ff}',
      '.net-detail{margin-top:8px;border:1px solid #dde3eb;border-radius:4px;padding:8px;padding-bottom:96px}',
      '.net-section-btn{display:block;width:100%;text-align:left;font-weight:600;margin-top:4px}',
      '.net-copy-wrap{position:relative;display:inline-block}',
      '.net-copy-menu{display:none;position:absolute;top:100%;left:0;z-index:10;min-width:150px}',
      '.net-copy-menu-inner{display:flex;flex-direction:column;background:white;border:1px solid #ccd3de;border-radius:4px}',
      '.net-copy-wrap:hover .net-copy-menu,.net-copy-wrap:focus-within .net-copy-menu,.net-copy-wrap.open .net-copy-menu{display:block}',
      '.CodeMirror-code{font:12px/1.5 ui-monospace,monospace;white-space:pre;overflow:auto;background:#f7f9fc;padding:8px;border-radius:4px}',
      '.CodeMirror-line{min-height:1.5em}',
      '.pretty-error{display:inline-block;margin-left:6px;padding:1px 5px;background:#d33;color:white;border-radius:3px;font-size:11px}',
      '.console-source{display:inline-block;min-width:5ch;color:#667085}',
      '.console-line-count{display:inline-block;min-width:16px;padding:0 4px;margin-right:4px;border-radius:8px;background:#e2e8f0;color:#242830;font-size:11px;text-align:center}',
      '.console-location{margin-right:6px;color:#667085;font-size:11px}',
      '.tab-errors{white-space:pre-wrap;font:12px/1.6 ui-monospace,monospace}',
    ].join('');
    doc.head.querySelector('style[data-trace-renderer]')?.remove();
    style.setAttribute('data-trace-renderer','');
    doc.head.append(style);

    const openBtn = make('button', {
      title: 'Open in VS Code',
      style: 'float:right',
      onclick: () => callbacks.open?.(test.location),
    }, 'Open in VS Code');
    openBtn.hidden = !canOpen || !test;

    const actions = make('div', { 'data-testid': 'actions-tree', role: 'tree', tabindex: '0' });
    if (!result) actions.textContent = running ? 'Running…' : test ? 'Did not run' : 'Select a test to view its actions';
    const runStatus = make('div', { 'data-testid': 'workbench-run-status' },
      running ? 'Running' : !result ? '' : result.status === 'passed' ? 'Passed' : result.status === 'skipped' ? 'Skipped' : 'Failed');
    if (payload?.standalone) {
      // A context trace does not contain a test verdict.
      runStatus.textContent = traceData.actions.length ? 'Trace Viewer' : 'No recorded actions';
      runStatus.style.cssText = 'padding:12px 16px;font-weight:600';
    }
    runStatus.hidden = !result && !running;

    const attachments = make('section', { class: 'tab-attachments attachments-tab', role: 'tabpanel', 'aria-label': 'Attachments' });
    const strip = make('div', {});
    const controls = new Map();
    const screenshots = [];
    const diffImages = { diff: null, actual: null, expected: null };
    function linked(text) {
      const row = make('span', {});
      const pattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s]+)/g;
      let start = 0;
      for (const match of text.matchAll(pattern)) {
        const href = match[2] || match[3];
        const link = make('a', { href, target: '_blank', rel: 'noopener noreferrer' }, match[1] || href);
        link.onclick = event => {
          event.preventDefault();
          event.stopPropagation();
          let url;
          try { url = new URL(href); } catch { return; }
          if (!fixtureOrigin || url.origin !== fixtureOrigin || url.username || url.password) return;
          const popup = window.open('about:blank', '_blank');
          if (popup) {
            popup.opener = null;
            popup.location.replace(url.href);
          }
        };
        row.append(text.slice(start, match.index), link);
        start = match.index + match[0].length;
      }
      row.append(text.slice(start));
      return row;
    }
    for (const item of result?.attachments ?? []) {
      if (item.name === 'screenshot' && item.contentType === 'image/png' && item.body) {
        const src = 'data:image/png;base64,' + item.body;
        strip.append(make('img', { class: 'film-strip-frame', width: 150, alt: item.name, src }));
        screenshots.push(src);
        continue;
      }
      if (item.name === 'trace') continue;
      if (item.contentType?.startsWith('image/') && item.body) {
        const src = 'data:' + item.contentType + ';base64,' + item.body;
        if (/-diff\.\w+$/i.test(item.name)) diffImages.diff = src;
        else if (/-actual\.\w+$/i.test(item.name)) diffImages.actual = src;
        else if (/-expected\.\w+$/i.test(item.name)) diffImages.expected = src;
      }
      const body = make('pre', {});
      body.hidden = true;
      const button = make('button', { 'aria-label': item.name, onclick: () => body.hidden = !body.hidden }, linked(item.name));
      controls.set(item.name, button);
      const title = make('div', { class: 'expandable-title', style: 'display:flex;gap:8px;padding:4px' }, button);
      if (item.body !== undefined) {
        title.append(make('a', { download: item.name, href: 'data:application/octet-stream;base64,' + item.body }, 'download'));
        if (item.contentType?.startsWith('text/')) {
          const bytes = Uint8Array.from(atob(item.body), c => c.charCodeAt(0));
          body.append(linked(new TextDecoder().decode(bytes)));
        }
      }
      attachments.append(title, body);
    }
    if (diffImages.diff || (diffImages.actual && diffImages.expected)) {
      const box = make('div', { 'data-testid': 'test-result-image-mismatch' });
      const labels = make('div', { style: 'display:flex;gap:4px;margin-bottom:4px' });
      const img = make('img', { alt: 'image diff', style: 'max-width:100%' });
      const pick = (mode) => {
        const src = diffImages[mode] || diffImages.diff || diffImages.actual || diffImages.expected;
        if (src) img.setAttribute('src', src);
      };
      if (diffImages.diff) labels.append(make('button', { type: 'button', onclick: () => pick('diff') }, 'Diff'));
      if (diffImages.actual) labels.append(make('button', { type: 'button', onclick: () => pick('actual') }, 'Actual'));
      if (diffImages.expected) labels.append(make('button', { type: 'button', onclick: () => pick('expected') }, 'Expected'));
      pick(diffImages.diff ? 'diff' : 'actual');
      box.append(labels, img);
      attachments.append(box);
    }
    if (screenshots.length) {
      const section = make('div', { class: 'attachments-section' }, make('h4', {}, 'Screenshots'));
      for (const src of screenshots)
        section.append(make('div', { class: 'attachment-item' }, make('img', { alt: 'screenshot', src, style: 'max-width:100%' })));
      attachments.append(section);
    }

    const snapshots = (traceData?.snapshots ?? []).filter(s => s.isMainFrame !== false);
    const snapshotView = createSnapshotView(make, snapshots, copyButton, traceOnly);
    const snapshotsByCall = new Map();
    for (const snapshot of snapshots) {
      if (!snapshotsByCall.has(snapshot.callId)) snapshotsByCall.set(snapshot.callId, []);
      snapshotsByCall.get(snapshot.callId).push(snapshot);
    }
    const stepSnapshots = new Map();
    const categories = new Map();
    const counts = { getters: 0, network: 0, config: 0 };
    const stepCallIds = new Map();
    const stepDisplayTitles = new Map();
    {
      let actionCursor = 0;
      let previousAfter;
      const snapshotIds = [...snapshotsByCall.keys()];
      let snapshotCursor = 0;
      const walkSteps = (steps, prefix) => {
        for (let i = 0; i < (steps?.length ?? 0); i++) {
          const step = steps[i];
          const key = prefix ? prefix + '.' + i : String(i);
          let title = formatSingleLineTitle(step.title);
          if (step.subtitle && !traceActions.length) title += ' ' + formatSingleLineTitle(step.subtitle);
          if (step.callId && (detail.byId.has(step.callId) || !traceActions.length)) {
            stepCallIds.set(key, step.callId);
          } else if (traceActions.length) {
            for (let j = actionCursor; j < traceActions.length; j++) {
              const act = traceActions[j];
              if (step.title === act.title || stepMatchesAction(step.title, act) ||
                  String(step.title).toLowerCase().replaceAll(' ', '') === String(act.method || '').toLowerCase()) {
                actionCursor = j + 1;
                if (act.callId) stepCallIds.set(key, act.callId);
                break;
              }
            }
          }
          const action = detail.byId.get(stepCallIds.get(key));
          const category = detail.category(action);
          if (category) { categories.set(key, category); counts[category]++; }
          if (action?.suffix && !title.includes(action.suffix.trim())) title += action.suffix;
          stepDisplayTitles.set(key, title);
          // A report-only group spans the first and last captured child.
          // Synchronous assertions observe the preceding DOM without a browser call.
          let pool = snapshotsByCall.get(stepCallIds.get(key)) ?? [];
          if (!traceActions.length && !step.callId && !step.steps?.length && !/^(Before|After) Hooks$/.test(step.title))
            pool = snapshotsByCall.get(snapshotIds[snapshotCursor++]) ?? [];
          // While an action is pending the last completed document stays
          // visible. Do not assign a future snapshot to an earlier step.
          if (!pool.length && result?.status === 'running' && previousAfter && !step.steps?.length)
            pool = [previousAfter];
          if (pool.length) previousAfter = pool.findLast(s => s.phase === 'after');
          if (step.steps?.length) {
            walkSteps(step.steps, key);
            if (!pool.length) {
              const children = step.steps.map((_, n) => stepSnapshots.get(key + '.' + n)).filter(items => items?.length);
              if (children.length) pool = [children[0][0], children.at(-1).at(-1)];
            }
          } else if (!action && /^Expect "/.test(step.title) && previousAfter) {
            pool = [previousAfter];
          }
          stepSnapshots.set(key, pool);
        }
      };
      walkSteps(result?.steps ?? [], '');
    }

    function renderSelection() {
      const callId = stepCallIds.get(selectedStepKey);
      detail.show(detail.byId.get(callId), stepDisplayTitles.get(selectedStepKey));
      const pool = stepSnapshots.get(selectedStepKey) ?? (selectedStepKey === undefined ? snapshots : []);
      const phase = uiState.snapshotPhase;
      const chosen = pool.findLast(s => s.phase === phase) ?? pool.findLast(s => s.phase === 'after') ?? pool.at(-1);
      snapshotView.show(chosen, phase, next => { uiState.snapshotPhase = next; renderSelection(); });
    }

    const expandedSteps = uiState.expandedStepsByTest.get(testKey) ?? new Set();
    const topSteps = result?.steps ?? [];
    if (topSteps.length && !uiState.expandedStepsByTest.has(testKey)) {
      const index = topSteps.findIndex(s => s.title === 'Before Hooks');
      const children = topSteps[index]?.steps;
      if (children?.length && children.every(s => s.category === 'fixture' && s.location && !s.boxed))
        expandedSteps.add(String(index));
      uiState.expandedStepsByTest.set(testKey, expandedSteps);
    }
    let selectedStepKey = uiState.selectedStepByTest.get(testKey);
    if ((selectedStepKey === undefined || (running && !uiState.manualStepByTest.has(testKey))) && topSteps.length) {
      const nonHook = topSteps.map((s, i) => [s, String(i)]).filter(([s, key]) =>
        !/^(Before|After) Hooks$/.test(s.title) && (!categories.has(key) || uiState.actionFilters[categories.get(key)]));
      selectedStepKey = nonHook.length ? nonHook.at(-1)[1] : String(topSteps.length - 1);
      uiState.selectedStepByTest.set(testKey, selectedStepKey);
    }

    renderSelection();
    const search = make('input', { type: 'search', 'aria-label': 'Filter actions', placeholder: 'Filter actions',
      oninput: () => renderActionsTree() });
    const hiddenCount = make('span', { style: 'margin:0 8px' });
    const showAll = make('button', { class: 'action-list-show-all', type: 'button', onclick: () => {
      uiState.filteredStepByTest.delete(testKey);
      renderActionsTree();
      actions.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
      actions.focus({ preventScroll: true });
    } }, 'Show all');

    function buildStepItems(steps, prefix, explicitKeys) {
      const nodes = [];
      for (let i = 0; i < (steps?.length ?? 0); i++) {
        const step = steps[i];
        const key = explicitKeys?.[i] ?? (prefix ? prefix + '.' + i : String(i));
        if (step.boxed && !uiState.actionFilters.config) continue;
        const children = step.steps ?? [];
        const hasChildren = children.length > 0;
        const category = categories.get(key);
        if (category && !uiState.actionFilters[category]) continue;
        const query = search.value.trim().toLowerCase();
        const matches = !query || (stepDisplayTitles.get(key) ?? step.title).toLowerCase().includes(query);
        const expanded = hasChildren && (expandedSteps.has(key) || (running && step.duration === undefined) || Boolean(query));
        const nested = expanded ? buildStepItems(children, key) : [];
        if (!matches && !nested.length) continue;
        const selected = key === selectedStepKey;
        const isPending = running && step.duration === undefined && !hasChildren;
        const chevron = make('i', {
          class: 'codicon ' + (hasChildren ? (expanded ? 'codicon-chevron-down' : 'codicon-chevron-right') : (isPending ? 'codicon-loading' : 'codicon-blank')),
          onclick: event => {
            if (!hasChildren) return;
            event.stopPropagation();
            if (expandedSteps.has(key)) expandedSteps.delete(key);
            else expandedSteps.add(key);
            renderActionsTree();
          },
        });
        const displayTitle = stepDisplayTitles.get(key) ?? formatSingleLineTitle(step.title);
        const labelChildren = [payload?.standalone ? displayTitle : displayTitle + (step.duration ?? 0) + 'ms'];
        if (step.skipped || step.annotations?.some(a => a.type === 'skip')) labelChildren.push(make('span', { class: 'action-skipped', role: 'img', 'aria-label': 'skipped', title: 'skipped' }, '⊘'));
        const label = make('span', {class:'action-title', title:displayTitle}, ...labelChildren);
        const row = make('div', {
          class: 'action-row',
          onclick: () => {
            selectedStepKey = key;
            uiState.selectedStepByTest.set(testKey, key);
            uiState.manualStepByTest.set(testKey, key);
            if (step.location?.line) { activeLine = step.location.line; renderSourceLines(); }
            actions.querySelector('[aria-selected=true]')?.setAttribute('aria-selected', 'false');
            item.setAttribute('aria-selected', 'true');
            renderSelection();
            actions.focus({ preventScroll: true });
          },
          ondblclick: event => {
            event.stopPropagation();
            const next = uiState.filteredStepByTest.get(testKey) === key ? null : key;
            if (next) uiState.filteredStepByTest.set(testKey, next);
            else uiState.filteredStepByTest.delete(testKey);
            renderActionsTree();
          },
        }, chevron, label);
        if (payload?.standalone && step.duration !== undefined)
          row.append(make('span',{style:'margin-left:auto;font-variant-numeric:tabular-nums;color:#516581'},step.duration+' ms'));
        for (const index of step.attachmentIndices ?? []) {
          const name = result.attachments?.[index]?.name;
          if (!name || !controls.has(name)) continue;
          row.append(make('button', {
            'aria-label': 'Open Attachment',
            onclick: event => { event.stopPropagation(); show('attachments'); controls.get(name).scrollIntoView({ block: 'center' }); },
          }, '↗'));
        }
        const item = make('div', {
          role: 'treeitem',
          'data-step-key': key,
          'aria-selected': String(selected),
          ...(hasChildren ? { 'aria-expanded': String(expanded) } : {}),
        }, row);
        if (expanded) item.append(make('div', { role: 'group' }, ...nested));
        nodes.push(item);
      }
      return nodes;
    }

    const actionFilterPanel = make('div', { class: 'action-filters', role: 'dialog' });
    const renderActionFilterPanel = () => {
      actionFilterPanel.hidden = !uiState.actionFiltersOpen;
      const items = [
        ['getters', 'Getters'],
        ['network', 'Network routes'],
        ['config', 'Configuration'],
      ];
      actionFilterPanel.replaceChildren(...items.map(([key, label]) => {
        const box = make('input', {
          type: 'checkbox',
          onchange: () => { uiState.actionFilters[key] = box.checked; renderActionsTree(); },
        });
        box.checked = Boolean(uiState.actionFilters[key]);
        return make('label', { class: 'setting' }, box, make('span', {}, label), counts[key] ? ' ' + counts[key] : '');
      }));
    };
    const actionFilterBtn = make('button', {
      type: 'button',
      'aria-label': 'Filter actions',
      style: 'float:right;margin:4px 8px',
      onclick: () => { uiState.actionFiltersOpen = !uiState.actionFiltersOpen; renderActionFilterPanel(); },
    }, 'Filter actions');
    renderActionFilterPanel();

    function findStepByKey(steps, targetKey, prefix = '') {
      for (let i = 0; i < (steps?.length ?? 0); i++) {
        const key = prefix ? prefix + '.' + i : String(i);
        if (key === targetKey) return steps[i];
        const found = findStepByKey(steps[i].steps, targetKey, key);
        if (found) return found;
      }
      return null;
    }

    function hoistedHookAttachments(steps) {
      const found = [];
      const walk = list => {
        for (const s of list ?? []) {
          if (s.attachmentIndices?.some(idx => controls.has(result.attachments?.[idx]?.name)))
            found.push(s);
          else
            walk(s.steps);
        }
      };
      for (const s of steps ?? []) {
        if (/^(Before|After) Hooks$/.test(s.title)) walk(s.steps);
      }
      return found;
    }

    function renderActionsTree() {
      const hidden = Object.keys(counts).reduce((n, key) => n + (uiState.actionFilters[key] ? 0 : counts[key]), 0);
      hiddenCount.textContent = hidden ? hidden + ' hidden' : '';
      showAll.hidden = !uiState.filteredStepByTest.has(testKey);
      if (!result) {
        actions.textContent = running ? 'Running…' : test ? 'Did not run' : 'Select a test to view its actions';
        return;
      }
      const activeFilter = uiState.filteredStepByTest.get(testKey);
      const filteredStep = activeFilter ? findStepByKey(topSteps, activeFilter) : null;
      const list = filteredStep
        ? [filteredStep]
        : [...topSteps, ...hoistedHookAttachments(topSteps).filter(h => !topSteps.includes(h))];
      actions.replaceChildren(...buildStepItems(list, '', filteredStep ? [activeFilter] : undefined));
    }

    actions.onkeydown = event => {
      if (!selectedStepKey) return;
      const step = findStepByKey(topSteps, selectedStepKey);
      if (event.key === 'ArrowRight' && step?.steps?.length) {
        event.preventDefault();
        expandedSteps.add(selectedStepKey);
        renderActionsTree();
      } else if (event.key === 'ArrowLeft' && expandedSteps.has(selectedStepKey)) {
        event.preventDefault();
        expandedSteps.delete(selectedStepKey);
        renderActionsTree();
      }
    };
    renderActionsTree();

    const filename = make('strong', { class: 'source-tab-file-name' }, test?.file ?? '');
    const code = make('pre', { class: 'CodeMirror CodeMirror-code', 'data-testid': 'source-code-mirror' });
    const location = test?.diagnostic?.location ?? test?.location;
    const lines = sourceText ? sourceText.split('\n') : [];
    const selectedStepObj = selectedStepKey !== undefined ? findStepByKey(topSteps, selectedStepKey) : null;
    let activeLine = test?.diagnostic?.location?.line || selectedStepObj?.location?.line || location?.line || 0;
    function renderSourceLines() {
      code.replaceChildren();
      lines.forEach((text, i) => code.append(make('div', { class: i + 1 === activeLine ? 'source-line-running' : '' },
        make('span', { class: 'ln', 'aria-hidden': 'true' }, String(i + 1)), text)));
      if (test?.diagnostic) code.append(make('div', { class: 'CodeMirror-linewidget' }, test.diagnostic.message));
    }
    renderSourceLines();
    const source = make('section', { 'data-testid': 'source-code' }, filename, ' ', openBtn, code);

    const annotations = make('section', { class: 'annotations-tab', role: 'tabpanel', 'aria-label': 'Annotations' });
    for (const { type, description } of result?.annotations ?? test?.test?.annotations ?? []) {
      const row = make('p', { class: 'annotation-item' }, make('strong', {}, type), ' ');
      for (const piece of (description ?? '').split(/(https?:\/\/[^\s]+)/g)) {
        const link = /^https?:\/\//.test(piece);
        row.append(link ? make('a', { href: piece, rel: 'noreferrer', target: '_blank' }, piece) : piece);
      }
      annotations.append(row);
    }

    const messages = make('div', { role: 'listbox' });
    const distinctSources = new Set([
      ...(traceData?.console ?? []).map(m => m.source),
      ...(traceData?.network ?? []).map(n => n.source),
    ].filter(s => s && s !== 'test'));
    const showIndexedSource = distinctSources.size > 1;
    const rawConsoleEntries = [];
    for (const msg of traceData?.console ?? []) {
      const text = String(msg.text ?? '');
      if (bloodSentinel.test(text)) continue;
      rawConsoleEntries.push({
        source: msg.source === 'test' ? 'test' : showIndexedSource ? (msg.source || 'page') : 'page',
        text,
        plain: stripAnsi(text),
        location: msg.location || null,
        fromPage: msg.source !== 'test',
      });
    }
    const streams = traceData?.console?.some(m => m.source === 'test') ? [] : [result?.stdout, result?.stderr];
    for (const stream of streams) for (const entry of stream ?? []) {
      const raw = entry.text ?? new TextDecoder().decode(Uint8Array.from(atob(entry.buffer ?? ''), c => c.charCodeAt(0)));
      const linesList = String(raw).replace(/\r?\n$/, '').split(/\r?\n/);
      for (const line of linesList) {
        if (chromiumDiag.test(line)) continue;
        rawConsoleEntries.push({
          source: 'test',
          text: line,
          plain: stripAnsi(line),
          location: null,
          fromPage: false,
        });
      }
    }
    const collapsedConsole = [];
    for (const entry of rawConsoleEntries) {
      const prev = collapsedConsole.at(-1);
      if (prev && prev.source === entry.source && prev.plain === entry.plain && prev.fromPage === entry.fromPage && prev.location?.lineNumber === entry.location?.lineNumber) {
        prev.count++;
      } else {
        collapsedConsole.push({ ...entry, count: 1 });
      }
    }
    for (const msg of collapsedConsole) {
      const msgSpan = make('span', { class: 'console-line-message' });
      appendConsoleText(msgSpan, msg.text, msg.fromPage);
      const optionChildren = [make('span', { class: 'console-source' }, msg.source), ' '];
      if (msg.location && !msg.location.url && msg.location.lineNumber > 0)
        optionChildren.push(make('span', { class: 'console-location' }, '<anonymous>:' + msg.location.lineNumber), ' ');
      if (msg.count > 1) optionChildren.push(make('span', { class: 'console-line-count' }, String(msg.count)), ' ');
      optionChildren.push(msgSpan);
      messages.append(make('div', { role: 'option' }, ...optionChildren));
    }
    const output = make('section', { class: 'console-tab', role: 'tabpanel', 'aria-label': 'Console' }, messages);

    const errorsPanel = make('section', { class: 'tab-errors', role: 'tabpanel', 'aria-label': 'Errors' });
    const resultErrors = result?.errors ?? [];
    if (!resultErrors.length) {
      errorsPanel.textContent = 'No errors';
    } else {
      const formatErrorWithCause = err => {
        if (!err) return '';
        let out = String(err.stack || err.message || err);
        let cur = err.cause;
        while (cur) {
          out += '\n[cause]: ' + String(cur.message || cur).split('\n')[0];
          cur = cur.cause;
        }
        if (out.includes('\n[cause]:'))
          out = out.split('\n').filter(line => !/^\s+at\s+/.test(line)).join('\n');
        return out;
      };
      const copyPrompt = make('button', {
        onclick: () => {
          const parts = [];
          for (const err of resultErrors) {
            const msg = formatErrorWithCause(err);
            const locMatch = test?.file && new RegExp(test.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(\\d+)(?::(\\d+))?').exec(msg);
            const errLine = locMatch ? Number(locMatch[1]) : activeLine;
            const errCol = locMatch && locMatch[2] ? Number(locMatch[2]) : 0;
            const firstLine = String(err.message || msg).split('\n')[0];
            parts.push(msg);
            if (sourceText) {
              const framed = lines.map((l, i) => {
                const ln = i + 1;
                const prefix = (ln === errLine ? '> ' : '  ') + String(ln).padStart(String(lines.length).length, ' ') + ' | ' + l;
                if (ln !== errLine) return prefix;
                const gutter = '  ' + ' '.repeat(String(lines.length).length) + ' | ' + ' '.repeat(Math.max(0, errCol - 1)) + '^ ' + firstLine;
                return prefix + '\n' + gutter;
              }).join('\n');
              parts.push(framed);
            }
          }
          (doc.defaultView?.navigator || navigator).clipboard?.writeText?.(parts.join('\n\n'));
        },
      }, 'Copy prompt');
      errorsPanel.append(copyPrompt);
      for (const err of resultErrors) {
        const rawMsg = String(err.stack || err.message || err);
        const msg = formatErrorWithCause(err);
        errorsPanel.append(make('pre', {}, msg));
        const match = test?.file && new RegExp(test.file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ':(\\d+)').exec(rawMsg);
        if (match) {
          const errLine = Number(match[1]);
          errorsPanel.append(make('button', {
            onclick: () => { activeLine = errLine; renderSourceLines(); show('source'); },
          }, test.file + ':' + errLine));
        }
      }
    }

    // Network tab
    const netPanel = make('section', { class: 'tab-network', role: 'tabpanel', 'aria-label': 'Network' });
    const netEntries = traceData?.network ?? [];
    const hasSources = netEntries.some(e => e.source);
    const filterInput = make('input', {
      type: 'search',
      placeholder: 'Filter network',
      'aria-label': 'Filter network',
      oninput: () => { uiState.netFilter = filterInput.value; renderNetwork(); },
    });
    filterInput.value = uiState.netFilter;
    const typeNames = ['All', 'Fetch', 'HTML', 'JS', 'CSS', 'Font', 'Image'];
    const typeButtons = make('div', { style: 'display:flex;gap:3px;flex-wrap:wrap' });
    const listBox = make('div', { role: 'listbox', 'aria-label': 'Network requests' });
    const detailBox = make('div', { class: 'net-detail' });
    detailBox.hidden = true;
    const netBar = make('div', { class: 'net-bar' }, filterInput, typeButtons);
    if (hasSources) netBar.append(make('span', { style: 'margin-left:auto;color:#667085' }, 'Source'));
    netPanel.append(netBar, listBox, detailBox);

    function sectionToggle(id, title, bodyNode) {
      if (!uiState.netSections.has(id)) uiState.netSections.set(id, true);
      const isOpen = uiState.netSections.get(id);
      const region = make('div', { role: 'region', 'aria-label': title }, bodyNode);
      region.hidden = !isOpen;
      const btn = make('button', {
        type: 'button',
        class: 'net-section-btn',
        'aria-expanded': String(isOpen),
        onclick: () => {
          const next = !uiState.netSections.get(id);
          uiState.netSections.set(id, next);
          region.hidden = !next;
          btn.setAttribute('aria-expanded', String(next));
        },
      }, title);
      return make('div', {}, btn, region);
    }

    function renderNetworkDetail(entry) {
      if (!entry) { detailBox.hidden = true; detailBox.replaceChildren(); return; }
      detailBox.hidden = false;
      const closeBtn = make('button', {
        type: 'button',
        'aria-label': 'Close',
        onclick: () => { uiState.netSelectedIndex = -1; uiState.netSelectedUrl = null; renderNetwork(); },
      }, 'Close');
      const copyMenu = make('div', { class: 'net-copy-menu' },
        make('div', { class: 'net-copy-menu-inner' },
          make('button', { type: 'button', onclick: () => { copyWrap.classList.remove('open'); (doc.defaultView?.navigator || navigator).clipboard?.writeText?.(asCurl(entry)); } }, 'Copy as cURL'),
          make('button', { type: 'button', onclick: () => { copyWrap.classList.remove('open'); (doc.defaultView?.navigator || navigator).clipboard?.writeText?.(asFetch(entry)); } }, 'Copy as Fetch'),
          make('button', { type: 'button', onclick: () => { copyWrap.classList.remove('open'); (doc.defaultView?.navigator || navigator).clipboard?.writeText?.(asPlaywright(entry)); } }, 'Copy as Playwright'),
        ),
      );
      let copyCloseTimer = null;
      const copyWrap = make('div', {
        class: 'net-copy-wrap',
        onpointerenter: () => { if (copyCloseTimer) { clearTimeout(copyCloseTimer); copyCloseTimer = null; } copyWrap.classList.add('open'); },
        onmouseleave: () => { copyCloseTimer = setTimeout(() => { copyWrap.classList.remove('open'); copyCloseTimer = null; }, 250); },
      },
        make('button', { type: 'button', onclick: () => copyWrap.classList.toggle('open') }, 'Copy request'),
        copyMenu,
      );

      const generalBody = make('div', {},
        make('div', {}, 'Start ' + (entry.startedDateTime || '') + ' Duration' + Math.round(entry.duration || 0) + 'ms'),
        make('div', {}, entry.method + ' ' + entry.url),
        make('div', {}, 'Status: ' + entry.status + (entry.statusText ? ' ' + entry.statusText : '')),
      );
      const reqHeadersTitle = 'Request Headers × ' + (entry.requestHeaders?.length || 0);
      const reqHeadersTable = make('table', {}, make('tbody', {}, ...(entry.requestHeaders || []).map(h =>
        make('tr', {}, make('td', {}, h.name), make('td', {}, h.value)))));
      const resHeadersTitle = 'Response Headers × ' + (entry.responseHeaders?.length || 0);
      const resHeadersTable = make('table', {}, make('tbody', {}, ...(entry.responseHeaders || []).map(h =>
        make('tr', {}, make('td', {}, h.name), make('td', {}, h.value)))));
      const headersPanel = make('div', { role: 'tabpanel', 'aria-label': 'Headers' },
        sectionToggle('general', 'General', generalBody),
        sectionToggle('req-headers', reqHeadersTitle, reqHeadersTable),
        sectionToggle('res-headers', resHeadersTitle, resHeadersTable),
      );

      const payloadPanel = make('div', { role: 'tabpanel', 'aria-label': 'Payload' });
      if (entry.queryString?.length) {
        const qTitle = 'Query String Parameters × ' + entry.queryString.length;
        const qTable = make('table', {}, make('tbody', {}, ...entry.queryString.map(p =>
          make('tr', {}, make('td', {}, p.name), make('td', {}, p.value)))));
        payloadPanel.append(sectionToggle('query', qTitle, qTable));
      }
      if (entry.postData?.text) {
        const res = prettyBody(entry.postData.text, entry.postData.mimeType);
        const prettyBtn = make('button', {
          type: 'button',
          'aria-pressed': String(uiState.netPretty),
          onclick: () => { uiState.netPretty = !uiState.netPretty; renderNetworkDetail(entry); },
        }, 'Pretty print');
        const badge = make('span', { class: 'pretty-error', title: 'Formatting failed' }, '!');
        badge.hidden = !uiState.netPretty || res.ok;
        payloadPanel.append(prettyBtn, badge, codeMirrorView(uiState.netPretty ? res.formatted : entry.postData.text));
      }

      const responsePanel = make('div', { role: 'tabpanel', 'aria-label': 'Response' });
      if (entry.responseBinary) {
        responsePanel.textContent = 'Binary response (' + entry.responseSize + ' bytes)';
      } else {
        const res = prettyBody(entry.responseBody || '', entry.mimeType);
        const prettyBtn = make('button', {
          type: 'button',
          'aria-pressed': String(uiState.netPretty),
          onclick: () => { uiState.netPretty = !uiState.netPretty; renderNetworkDetail(entry); },
        }, 'Pretty print');
        const badge = make('span', { class: 'pretty-error', title: 'Formatting failed' }, '!');
        badge.hidden = !uiState.netPretty || res.ok;
        responsePanel.append(prettyBtn, badge, codeMirrorView(uiState.netPretty ? res.formatted : (entry.responseBody || '')));
      }

      const subPanes = { headers: headersPanel, payload: payloadPanel, response: responsePanel };
      function showSub(name) {
        uiState.netDetailTab = name;
        for (const [k, p] of Object.entries(subPanes)) p.hidden = k !== name;
      }
      showSub(uiState.netDetailTab);
      const subTabs = make('div', { role: 'tablist', style: 'display:flex;gap:4px;margin-bottom:6px;align-items:center' },
        make('button', { role: 'tab', onclick: () => showSub('headers') }, 'Headers'),
        make('button', { role: 'tab', onclick: () => showSub('payload') }, 'Payload'),
        make('button', { role: 'tab', onclick: () => showSub('response') }, 'Response'),
        copyWrap,
        closeBtn,
      );
      detailBox.replaceChildren(subTabs, headersPanel, payloadPanel, responsePanel);
    }

    function renderNetwork() {
      typeButtons.replaceChildren(...typeNames.map(name => {
        const active = name === 'All' ? uiState.netTypes.size === 0 : uiState.netTypes.has(name);
        return make('button', {
          type: 'button',
          class: active ? 'active' : '',
          onclick: event => {
            if (name === 'All') {
              uiState.netTypes.clear();
            } else if (event.ctrlKey || event.metaKey) {
              if (uiState.netTypes.has(name)) uiState.netTypes.delete(name);
              else uiState.netTypes.add(name);
            } else {
              uiState.netTypes = new Set([name]);
            }
            renderNetwork();
          },
        }, name);
      }));

      const q = uiState.netFilter.trim().toLowerCase();
      const filtered = netEntries.filter(entry => {
        if (uiState.netTypes.size && !uiState.netTypes.has(entry.resourceType)) return false;
        if (q && !entry.url.toLowerCase().includes(q)) return false;
        return true;
      });
      listBox.replaceChildren(...filtered.map((entry, idx) => {
        const selected = uiState.netSelectedUrl === entry.url && uiState.netSelectedIndex === idx;
        return make('div', {
          role: 'option',
          class: 'net-row',
          'aria-selected': String(selected),
          onclick: () => {
            uiState.netSelectedIndex = idx;
            uiState.netSelectedUrl = entry.url;
            renderNetwork();
          },
        },
        make('span', {}, String(entry.status || '')),
        make('span', {}, entry.method),
        make('span', { style: 'flex:1;overflow:hidden;text-overflow:ellipsis' }, shortUrl(entry.url)),
        ...(entry.source ? [make('span', { style: 'color:#667085' }, entry.source)] : []));
      }));
      const selEntry = uiState.netSelectedIndex >= 0 ? filtered[uiState.netSelectedIndex] : null;
      renderNetworkDetail(selEntry && selEntry.url === uiState.netSelectedUrl ? selEntry : null);
    }
    renderNetwork();

    const metadata = make('section', { role: 'tabpanel', 'aria-label': 'Metadata' });
    for (const [name, value] of Object.entries(traceData?.metadata ?? {})) {
      if (value == null) continue;
      const text = name === 'start time' ? new Date(value).toLocaleString() : String(value);
      metadata.append(make('div', { class: 'call-line' }, make('span', {}, name + ':' + text)));
    }
    const panes = { call: detail.call, log: detail.log, metadata, annotations, source, attachments, console: output, errors: errorsPanel, network: netPanel };
    const tabContent = make('div', { class: 'tab-content' });
    function show(name) {
      uiState.tab = panes[name] ? name : 'source';
      for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== uiState.tab;
      for (const [index,key] of Object.keys(panes).entries())
        tabs.children[index].setAttribute('aria-selected', String(key === uiState.tab));
      tabContent.replaceChildren(panes[uiState.tab]);
    }
    const tabs = make('section', { role: 'tablist', style: 'display:flex;gap:6px;flex-wrap:wrap' },
      make('button', { role: 'tab', onclick: () => show('call') }, 'Call'),
      make('button', { role: 'tab', onclick: () => show('log') }, 'Log'),
      make('button', { role: 'tab', onclick: () => show('metadata') }, 'Metadata'),
      make('button', { role: 'tab', onclick: () => show('annotations') }, 'Annotations'),
      make('button', { role: 'tab', onclick: () => show('source') }, test?.diagnostic ? make('span', {}, 'Source', make('sup', {}, '1')) : 'Source'),
      make('button', { role: 'tab', onclick: () => show('attachments') }, 'Attachments'),
      make('button', { role: 'tab', onclick: () => show('console') }, 'Console'),
      make('button', { role: 'tab', onclick: () => show('errors') }, 'Errors'),
      make('button', { role: 'tab', onclick: () => show('network') }, 'Network'),
    );
    show(uiState.tab);
    doc.body.replaceChildren(strip, runStatus, search, hiddenCount, showAll, actionFilterBtn, actionFilterPanel, actions, snapshotView.panel, tabs, tabContent);
  }

  return { render };
}

function traceViewerClient() {
  const cfg = JSON.parse(document.getElementById('trace-config').textContent);
  const renderer = createTraceRenderer(document, {
    open: location => window.parent.postMessage({ type: 'open', location }, cfg.uiOrigin),
  });
  window.addEventListener('message', event => {
    if (event.origin !== cfg.uiOrigin) return;
    if (event.data?.type === 'render') renderer.render(event.data.payload);
  });
  window.addEventListener('keydown', event => {
    if (event.key === 'F5' || (event.ctrlKey && event.code === 'Backquote')) {
      event.preventDefault();
      window.parent.postMessage({ type: 'keydown', key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, code: event.code }, cfg.uiOrigin);
    }
  });
  window.parent.postMessage({ type: 'ready' }, cfg.uiOrigin);
}

function client() {
  const cfgNode = document.getElementById('ui-config');
  const cfg = cfgNode ? JSON.parse(cfgNode.textContent) : {};
  const remoteTrace = Boolean(cfg.traceViewerUrl && cfg.traceOrigin);
  const api = path => cfg.wsPath ? new URL('../' + path.replace(/^\//, ''), location.href).href : path;
  const $ = id => document.getElementById(id);
  const make = (tag, props = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      if (key.startsWith('on')) node[key] = value;
      else node.setAttribute(key, value);
    }
    node.append(...children);
    return node;
  };
  const statuses = ['passed', 'failed', 'skipped'];
  const state = {
    tests: [], projects: [], configs: [], enabled: new Set(), results: new Map(), running: new Set(),
    expanded: new Map(), selected: null, selectedTest: null, revealed: new Set(), status: new Set(), busy: false, merge: false,
    summary: '', output: '',
  };
  const watched = new Set();
  const traceCache = new Map();
  let changed = false;
  let sources = {}, fixtureOrigin;
  let visible = [];
  let rows = [];
  let traceReady = false;
  let pendingPayload = null;
  let ws = null;
  const intentionalClose = new WeakSet();
  let unloading = false;

  const plain = text => String(text).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const localRenderer = remoteTrace ? null : createTraceRenderer($('trace').contentDocument, {
    open: location => window.__logForTest?.({ method: 'open', params: { location } }),
  });

  function sendTrace(payload) {
    if (remoteTrace) {
      pendingPayload = payload;
      if (traceReady) $('trace').contentWindow?.postMessage({ type: 'render', payload }, cfg.traceOrigin);
    } else {
      localRenderer.render(payload);
    }
  }

  function connectWS() {
    if (!cfg.wsPath) return;
    if (ws) {
      intentionalClose.add(ws);
      try { ws.close(); } catch {}
      ws = null;
    }
    $('disconnected').hidden = true;
    const url = new URL('../ws', location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url.href);
    ws = socket;
    socket.addEventListener('message', event => {
      try {
        const msg = JSON.parse(event.data);
        if (msg?.type === 'projectchange') refresh({ detail: msg.files || [] });
      } catch {}
    });
    socket.addEventListener('close', () => {
      if (ws === socket) ws = null;
      if (!intentionalClose.has(socket) && !unloading) {
        $('reload-link').href = location.href;
        $('disconnected').hidden = false;
      }
    });
  }

  window.addEventListener('beforeunload', () => {
    unloading = true;
    if (ws) { intentionalClose.add(ws); try { ws.close(); } catch {} }
  });

  if (remoteTrace) {
    window.addEventListener('message', event => {
      if (event.origin !== cfg.traceOrigin) return;
      const msg = event.data;
      if (msg?.type === 'ready') {
        traceReady = true;
        if (pendingPayload) $('trace').contentWindow?.postMessage({ type: 'render', payload: pendingPayload }, cfg.traceOrigin);
      } else if (msg?.type === 'open') {
        window.__logForTest?.({ method: 'open', params: { location: msg.location } });
      } else if (msg?.type === 'keydown') {
        shortcut(msg);
      }
    });
  }

  function collect(report) {
    const config = report.config || {};
    const projects = config.projects || [];
    const byId = new Map(projects.map(p => [p.id, p]));
    const root = (config.rootDir || '').replace(/\\/g, '/').replace(/\/$/, '');
    const tests = [];
    const visit = (suite, parents) => {
      for (const spec of suite.specs || []) {
        for (const test of spec.tests || []) {
          const project = test.projectName || '';
          const dir = (byId.get(test.projectId)?.testDir || root).replace(/\\/g, '/').replace(/\/$/, '');
          const prefix = root && dir.startsWith(root + '/') ? dir.slice(root.length + 1) + '/' : '';
          const path = sources[spec.file] ? spec.file : (prefix && !spec.file.startsWith(prefix) ? prefix + spec.file : spec.file);
          const locFile = (sources[spec.file] ? root : dir) + '/' + spec.file;
          const titles = [...parents, { title: spec.title, line: spec.line || 0 }];
          tests.push({
            id: JSON.stringify([project, path, titles.map(t => t.title), spec.line, test.repeatEachIndex]),
            project, projectIndex: projects.findIndex(p => p.id === test.projectId), path, location: { file: locFile, line: spec.line, column: spec.column }, file: spec.file, titles, tags: (spec.tags || []).map(t => t.replace(/^@/, '')), test,
          });
        }
      }
      for (const child of suite.suites || [])
        visit(child, child.title ? [...parents, { title: child.title, line: child.line || 0 }] : parents);
    };
    for (const suite of report.suites || []) visit(suite, []);
    for (const error of report.errors || []) {
      const file = Object.keys(sources).find(name => error.message.includes('/' + name + ':'));
      if (!file) continue;
      const line = Number(error.message.split('/' + file + ':').at(-1).match(/^\d+/)?.[0]);
      const location = error.location || { file: root + '/' + file, line, column: 1 };
      const syntax = error.message.match(/Expected '([^']+)', got '([^']+)'/);
      const message = syntax ? 'Expected "' + syntax[1] + '" but found "' + syntax[2] + '"'
        : /';' expected\./.test(error.message) ? 'Missing semicolon.'
        : error.message.split('\n')[0];
      const related = tests.filter(t => t.path === file);
      if (related.length) for (const test of related) test.diagnostic = { location, message };
      else tests.push({ id: file, path: file, file, project: '', titles: [], tags: [], test: {}, location, diagnostic: { location, message } });
    }
    return tests;
  }

  function resultOf(test) {
    const results = test.results || [];
    // An empty result list means listed or not run, never a real skip.
    if (!results.length) return null;
    const last = results[results.length - 1];
    if (last.status === 'interrupted') return null;
    const status = test.status === 'unexpected' ? 'failed' : test.status === 'skipped' ? 'skipped' : 'passed';
    return {
      status,
      duration: last.duration,
      stdout: last.stdout,
      stderr: last.stderr,
      steps: last.steps,
      attachments: last.attachments,
      annotations: last.annotations ?? test.annotations,
      errors: last.errors ?? (last.error ? [last.error] : []),
      traceData: last.traceData ?? null,
    };
  }

  const statusOf = test => state.results.get(test.id)?.status;

  function matches(test) {
    if (state.enabled.size && !state.enabled.has(test.project)) return false;
    if (state.running.has(test.id)) return true;
    if (state.status.size && !state.status.has(statusOf(test))) return false;
    const haystack = [test.path, ...test.titles.map(t => t.title)].join(' ').toLowerCase();
    return $('filter').value.toLowerCase().split(/\s+/).filter(Boolean).every(token =>
      token.startsWith('@') ? test.tags.some(tag => ('@' + tag).toLowerCase() === token) : haystack.includes(token));
  }

  function buildTree() {
    const top = { children: new Map(), tests: [] };
    const child = (parent, key, props) => {
      let node = parent.children.get(key);
      if (!node) {
        node = { ...props, id: JSON.stringify([parent.id || '', key]), children: new Map(), tests: [], parent };
        parent.children.set(key, node);
      }
      return node;
    };
    const multiple = (state.enabled.size || state.projects.length) > 1;
    const leaves = new Set();
    for (const test of visible) {
      let node = top;
      let titles = test.titles;
      if (state.merge) {
        if (titles.length === 1) titles = [{ title: '<anonymous>', line: 0 }, ...titles];
      } else {
        const parts = test.path.split('/');
        for (const [i, part] of parts.entries()) {
          node = child(node, (i === parts.length - 1 ? 'file:' : 'dir:') + part, { title: part, line: 0, path: true, dir: i < parts.length - 1 });
          if (i < parts.length - 1) node.tests.push(test);
        }
      }
      node.tests.push(test);
      for (const [i, { title, line }] of titles.entries()) {
        const leaf = i === titles.length - 1;
        node = child(node, leaf ? 'test:' + title + (state.merge ? ':' + test.path : '') : 'suite:' + title,
          { title, line: state.merge ? 0 : line, tags: leaf ? test.tags : [] });
        node.tests.push(test);
      }
      if (multiple) {
        child(node, 'project:' + test.project, { title: test.project, line: 0, tags: [] }).tests.push(test);
        leaves.add(node);
      }
    }
    for (const node of leaves) {
      if (node.children.size === 1) node.children.clear();
      else node.perProject = true;
    }
    let roots = [...top.children.values()];
    while (roots.length === 1 && roots[0].dir) roots = [...roots[0].children.values()];
    return roots;
  }

  const sorted = nodes => [...nodes].sort((a, b) =>
    (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || a.line - b.line ||
    (a.path && b.path ? a.title.localeCompare(b.title) : 0));

  function iconOf(node) {
    if (node.tests.some(t => state.running.has(t.id))) return state.active && !node.tests.some(t => t.id === state.active) ? 'clock' : 'loading';
    const all = node.tests.map(statusOf);
    if (all.includes('failed')) return 'error';
    if (all.every(s => s === 'skipped')) return 'circle-slash';
    if (all.every(s => s === 'passed' || s === 'skipped')) return 'check';
    return 'circle-outline';
  }

  function isExpanded(node, depth) {
    if (!node.children.size) return false;
    if (state.expanded.has(node.id)) return state.expanded.get(node.id);
    return depth === 0 || state.revealed.has(node.id) || !!$('filter').value.trim();
  }

  function setExpanded(node, value, deep) {
    state.expanded.set(node.id, value);
    if (deep) for (const next of node.children.values()) setExpanded(next, value, true);
  }

  function details(node) {
    const test = node?.tests[0];
    const result = test && state.results.get(test.id);
    const sourceText = test && (sources[test.path] ?? sources[test.file]);
    const traceData = result?.traceData ?? (test && traceCache.get(test.id)) ?? null;
    sendTrace({
      test: test ? { id: test.id, file: test.file, location: test.location, diagnostic: test.diagnostic, test: { annotations: test.test?.annotations } } : null,
      result: result ? { status: result.status, duration: result.duration, stdout: result.stdout, stderr: result.stderr, steps: result.steps, attachments: result.attachments, annotations: result.annotations, errors: result.errors } : null,
      running: Boolean(test && state.running.has(test.id)),
      sourceText: sourceText || '',
      fixtureOrigin,
      canOpen: Boolean(window.__logForTest),
      traceData,
    });
  }

  function select(node) {
    state.selected = node.id;
    state.selectedTest = !node.children.size && node.tests.length === 1 ? node.tests[0].id : null;
    details(node);
    render();
    $('tree').focus({ preventScroll: true });
  }

  function renderNode(node, depth) {
    const expandable = node.children.size > 0;
    const open = isExpanded(node, depth);
    const icon = iconOf(node);
    rows.push({ node, depth, open });

    const result = !expandable && node.tests.length === 1 && state.results.get(node.tests[0].id);
    const ms = result && result.status !== 'skipped' && !state.running.has(node.tests[0].id) ? result.duration : undefined;
    const time = ms === undefined ? '' : ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + 's';

    const title = make('span', { class: 'ui-mode-tree-item-title' }, node.title);
    for (const tag of node.tags || []) {
      title.append(make('span', {
        class: 'tag',
        onclick: event => { event.stopPropagation(); $('filter').value = '@' + tag; render(); },
      }, tag));
    }

    const chevron = make('i', {
      class: 'codicon codicon-' + (!expandable ? 'blank' : open ? 'chevron-down' : 'chevron-right'),
      onclick: event => {
        if (!expandable) return;
        event.stopPropagation();
        setExpanded(node, !open, event.altKey);
        render();
      },
    });
    const button = (label, text, props) => make('button', { type: 'button', 'aria-label': label, title: label, ...props }, text);
    const run = button('Run', '▶', { onclick: event => { event.stopPropagation(); select(node); runTests(node.tests); } });
    run.disabled = state.busy;
    const actions = make('span', { class: 'actions', ondblclick: event => event.stopPropagation() }, run,
      button('Show source', '↗', { onclick: event => { event.stopPropagation(); select(node); } }),
      button('Watch', make('span', { class: 'codicon-eye' }, '◉'), {
        class: 'toolbar-button eye' + (watched.has(node.id) ? ' toggled' : ''),
        onclick: event => {
          event.stopPropagation();
          if (watched.has(node.id)) watched.delete(node.id);
          else watched.add(node.id);
          select(node);
        },
      }));

    const header = make('div', {
      class: 'tree-view-entry', title: node.title,
      onclick: () => select(node),
      ondblclick: () => runTests(node.tests),
    });
    for (let i = 0; i < depth; i++) header.append(make('span', { class: 'tree-view-indent' }));
    header.append(chevron, make('i', { class: 'codicon codicon-' + icon }), title);
    if (time) header.append(make('span', { class: 'ui-mode-tree-item-time' }, time));
    header.append(actions);

    const label = ['[icon-' + icon + ']', node.title, ...(node.tags || []), time].filter(Boolean).join(' ');
    const item = make('div', { role: 'treeitem', 'aria-label': label, 'aria-selected': String(state.selected === node.id) }, header);
    if (expandable) item.setAttribute('aria-expanded', String(open));
    if (open) item.append(make('div', { role: 'group' }, ...sorted(node.children.values()).map(n => renderNode(n, depth + 1))));
    return item;
  }

  function firstFailed(nodes) {
    for (const node of nodes) {
      if (!node.children.size) {
        if (node.tests.some(t => statusOf(t) === 'failed')) return node;
        continue;
      }
      const found = firstFailed(sorted(node.children.values()));
      if (found) return found;
    }
  }

  function followSelection(roots) {
    state.revealed.clear();
    if (!state.selectedTest) return;
    const pending = [...roots];
    for (let node; (node = pending.pop());) {
      pending.push(...node.children.values());
      if (node.children.size || node.tests.length !== 1 || node.tests[0].id !== state.selectedTest) continue;
      for (let parent = node.parent; parent?.id; parent = parent.parent) state.revealed.add(parent.id);
      state.selected = node.id;
    }
  }

  function render() {
    visible = state.tests.filter(matches);
    rows = [];
    const scroll = $('tree').scrollTop;
    const roots = buildTree();
    followSelection(roots);
    $('tree').replaceChildren(...sorted(roots).map(node => renderNode(node, 0)));
    $('tree').scrollTop = scroll;
    $('summary').textContent = 'Status: ' + (statuses.filter(s => state.status.has(s)).join(' ') || 'all') +
      (state.projects.length ? ' Projects: ' + state.projects.filter(p => state.enabled.has(p)).join(' ') : '');
    $('stop').disabled = !state.running.size;
    $('run-all').disabled = state.busy || !visible.length;
    $('reload').disabled = state.busy;
    $('status').hidden = !state.summary;
    $('status').textContent = state.summary;
    $('output-text').textContent = $('output').hidden ? '' : state.output;
  }

  function request(targets) {
    const ids = new Set(targets.map(t => t.id));
    if (state.tests.every(t => ids.has(t.id))) return { files: [] };
    const paths = new Set(targets.map(t => t.path));
    const body = { files: [...paths] };
    if (state.tests.some(t => paths.has(t.path) && !ids.has(t.id))) {
      const patterns = new Set(targets.map(t => '^' +
        [t.project, t.file, ...t.titles.map(x => x.title)].filter(Boolean).map(escape).join(' ') + '(?: @\\S+)*$'));
      body.grep = [...patterns].join('|');
    }
    return body;
  }

  function projectSelection() {
    const projects = state.projects.filter(name => state.enabled.has(name));
    if (!projects.length) return {};
    const noDeps = projects.some(name => {
      const config = state.configs.find(p => p.name === name);
      return [...config?.dependencies ?? [], config?.teardown].some(dep => state.projects.includes(dep) && !state.enabled.has(dep));
    });
    return { projects, ...noDeps && { noDeps } };
  }

  async function json(url, options) {
    const response = await fetch(api(url), options);
    if (!response.ok) throw Error(url + ' failed with HTTP ' + response.status + ': ' + await response.text());
    return response.json();
  }

  const errorsOf = report => (report.errors || []).map(e => plain(e.message || e.stack || '')
    .replace("await isn't allowed in non-async function", '"await" can only be used inside an "async" function')
    .replace('await is only valid in async functions and the top level bodies of modules', '"await" can only be used inside an "async" function')).join('\n');

  function summarize(results, total) {
    const parts = statuses.map(s => [s, results.filter(r => r.status === s).length]).filter(([, n]) => n).map(([s, n]) => n + ' ' + s);
    return results.length + '/' + total + ' (' + Math.floor(results.length * 100 / total) + '%)' +
      (parts.length ? ' — ' + parts.join(', ') : '');
  }

  async function runTests(targets) {
    if (state.busy || !targets.length) return;
    targets = targets.filter(t => t.titles.length);
    if (!targets.length) return;
    const body = { ...request(targets), ...projectSelection(), ...$('max-failures').checked && { maxFailures: 1 } };
    state.busy = true;
    state.running = new Set(targets.map(t => t.id));
    for (const id of state.running) { state.results.delete(id); traceCache.delete(id); }
    state.summary = 'Running…';
    render();
    try {
      await window.__logForTest?.({ method: 'runTests', params: body });
      await json('/run', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      let data;
      const find = event => targets.find(t => t.projectIndex === Number(event.project) && event.file.endsWith('/' + t.path) &&
        t.titles.map(t => t.title).join(' › ') === event.title);
      const statusFor = status => status === 'passed' || status === 'skipped' ? status : 'failed';
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 100));
        data = await json('/progress');
        if (data.error) throw Error(data.error);
        if (data.report || data.stopped) break;
        for (const event of data.progress) {
          const target = find(event);
          if (!target) continue;
          if (event.status === 'running') {
            state.active = target.id;
            if ((!event.steps || event.revision === undefined) || event.revision !== state.results.get(target.id)?.revision) {
              if (event.steps) state.results.set(target.id, event);
              if (event.traceData) traceCache.set(target.id, event.traceData);
              if (state.selectedTest === target.id) details({ tests: [target] });
            }
          } else if (state.running.delete(target.id)) {
            state.results.set(target.id, { ...event, status: statusFor(event.status) });
            if (state.selectedTest === target.id) details({ tests: [target] });
          }
        }
        const completed = data.progress.filter(e => e.status !== 'running').length;
        const summary = statuses.map(s => [s, data.progress.filter(v => v.status !== 'running' && statusFor(v.status) === s).length])
          .filter(([, n]) => n).map(([s, n]) => n + ' ' + s);
        state.summary = 'Running ' + completed + '/' + targets.length + ' (' + Math.floor(100 * completed / targets.length) + '%)' +
          (summary.length ? ' — ' + summary.join(', ') : '');
        render();
      }
      if (data.stopped) {
        for (const event of data.progress) {
          const target = find(event);
          if (target && event.status !== 'running') state.results.set(target.id, { ...event, status: statusFor(event.status) });
        }
        const results = [...targets.map(t => state.results.get(t.id)).filter(r => r && r.status !== 'running'),
          ...data.progress.filter(e => e.status === 'running' && find(e)).map(() => ({ status: 'skipped' }))];
        state.summary = summarize(results, targets.length);
      } else {
        const { report, output } = data;
        const ran = collect(report);
        const results = [];
        for (const entry of ran) {
          const result = resultOf(entry.test);
          if (!result) continue;
          const live = data.progress?.find(e => find(e)?.id === entry.id)?.traceData;
          if (live) {
            const trace = result.traceData ??= {};
            if (live.console.length) trace.console = live.console;
            const pending = [...live.network];
            for (const request of trace.network ?? []) {
              const index = pending.findIndex(r => r.url === request.url && r.method === request.method && !r.source.startsWith('api#'));
              if (index < 0) continue;
              const [observed] = pending.splice(index, 1);
              if (observed.requestHeaders.length) request.requestHeaders = observed.requestHeaders;
              request.source = observed.source;
            }
            trace.network = [...(trace.network ?? []), ...pending];
          }
          state.results.set(entry.id, result);
          if (result.traceData) traceCache.set(entry.id, result.traceData);
          results.push(result);
        }
        state.summary = ran.length ? summarize(results, ran.length) : 'No tests were run';
        const text = plain(output || '');
        const errors = errorsOf(report);
        state.output += text + (errors && !text.includes(errors) ? '\n' + errors : '') + '\n';
      }
    } catch (error) {
      state.summary = 'Run failed';
      state.output += error.message + '\n';
      $('output').hidden = false;
    }
    state.busy = false;
    state.active = undefined;
    state.running = new Set();
    if (!rows.some(r => r.node.id === state.selected)) state.selected = null;
    render();
    const selected = rows.find(row => row.node.id === state.selected)?.node;
    details(selected);
    if (!selected || selected.perProject) {
      const failed = firstFailed(sorted(buildTree()));
      if (failed) select(failed);
    }
    if (changed) await refresh();
  }

  function renderFiltersPanel() {
    if ($('filters').hidden) {
      $('status-filters').replaceChildren();
      $('project-filters').replaceChildren();
      return;
    }
    $('status-filters').replaceChildren(...statuses.map(name => {
      const box = make('input', {
        type: 'checkbox',
        onchange: () => { state.status[box.checked ? 'add' : 'delete'](name); render(); },
      });
      box.checked = state.status.has(name);
      return make('label', { class: 'filter-entry' }, box, name);
    }));
    $('project-filters').replaceChildren(make('ul', {}, ...state.projects.map(name => {
      const box = make('input', {
        type: 'checkbox',
        onchange: () => { state.enabled[box.checked ? 'add' : 'delete'](name); render(); },
      });
      box.checked = state.enabled.has(name);
      return make('li', {}, make('label', { class: 'filter-entry' }, box, name));
    })));
  }

  function projectFilters() {
    renderFiltersPanel();
  }

  async function load() {
    state.busy = true;
    state.results.clear();
    traceCache.clear();
    state.summary = '';
    state.output = '';
    render();
    try {
      const data = await json($('changed').checked ? '/list?changed' : '/list');
      const report = Array.isArray(data) ? { suites: data } : data.report || data;
      sources = data.sources || {};
      fixtureOrigin = data.fixtureOrigin;
      state.tests = collect(report);
      state.configs = report.config?.projects ?? [];
      const names = report.config?.projects?.map(p => p.name) || state.tests.map(t => t.project);
      state.projects = [...new Set(names)].filter(Boolean);
      for (const name of state.enabled) if (!state.projects.includes(name)) state.enabled.delete(name);
      if (!state.enabled.size && state.projects.length) state.enabled.add(state.projects[0]);
      const errors = errorsOf(report);
      const serverOut = plain(data.output || '');
      state.output = serverOut + (errors && !serverOut.includes(errors) ? (serverOut ? '\n' : '') + errors + '\n' : '');
    } catch (error) {
      state.tests = [];
      state.output = error.message + '\n';
      $('output').hidden = false;
    }
    state.busy = false;
    projectFilters();
    render();
  }

  renderFiltersPanel();
  $('summary').onclick = () => {
    $('filters').hidden = !$('filters').hidden;
    $('summary').setAttribute('aria-expanded', String(!$('filters').hidden));
    renderFiltersPanel();
  };
  $('filter').oninput = render;
  $('run-all').onclick = () => runTests(visible);
  let watchAll = false;
  const changes = new Set();
  $('watch-all').onclick = () => {
    watchAll = !watchAll;
    $('watch-all').setAttribute('aria-pressed', String(watchAll));
  };
  $('stop').onclick = () => json('/stop', { method: 'POST' });
  async function refresh(event) {
    for (const path of event?.detail ?? []) changes.add(path);
    if (state.busy) { changed = true; return; }
    changed = false;
    const paths = new Set(state.tests.filter(test => changes.has(test.path)).map(test => test.path));
    changes.clear();
    await load();
    const ids = new Set(rows.filter(row => watched.has(row.node.id)).flatMap(row => row.node.tests.map(t => t.id)));
    if (watchAll || ids.size) await runTests(state.tests.filter(t => ids.has(t.id) || watchAll && paths.has(t.path)));
  }
  window.addEventListener('projectchange', refresh);
  $('changed').onchange = load;
  $('reload').onclick = () => { connectWS(); load(); };
  $('collapse').onclick = () => { state.selected = state.selectedTest = null; for (const root of buildTree()) setExpanded(root, false, true); render(); };
  $('expand').onclick = () => { for (const root of buildTree()) setExpanded(root, true, true); render(); };
  $('toggle-output').onclick = () => { $('output').hidden = !$('output').hidden; render(); };
  $('clear-output').onclick = () => { state.output = ''; render(); };
  $('merge').onchange = () => { state.merge = $('merge').checked; render(); };
  $('theme').onchange = () => { document.documentElement.dataset.theme = $('theme').value; };
  $('tree').onkeydown = event => {
    if (event.target !== $('tree')) return;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    const index = rows.findIndex(r => r.node.id === state.selected);
    if (index < 0) { if (rows.length) select(rows[0].node); return; }
    const { node, depth, open } = rows[index];
    if (event.key === 'Enter') runTests(node.tests);
    else if (event.key === 'ArrowUp') select(rows[Math.max(0, index - 1)].node);
    else if (event.key === 'ArrowDown') select(rows[Math.min(rows.length - 1, index + 1)].node);
    else if (event.key === 'ArrowRight') {
      if (node.children.size) setExpanded(node, true);
      render();
    } else if (open) {
      setExpanded(node, false);
      render();
    } else {
      const parent = rows.slice(0, index).reverse().find(r => r.depth < depth);
      if (parent) select(parent.node);
    }
  };
  function shortcut(event) {
    if (event.key === 'F5') {
      event.preventDefault?.();
      $(event.shiftKey ? 'stop' : 'run-all').click();
    } else if (event.ctrlKey && event.code === 'Backquote') {
      event.preventDefault?.();
      $('toggle-output').click();
    }
  }
  window.addEventListener('keydown', shortcut);
  if (!remoteTrace) $('trace').contentWindow.addEventListener('keydown', shortcut);
  details();
  connectWS();
  load();
}

function safeJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

export function traceViewerHTML({ uiOrigin, traceOrigin } = {}) {
  const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Trace Viewer</title>
</head>
<body>
<script type="application/json" id="trace-config">${safeJson({ uiOrigin, traceOrigin })}</script>
<script>
${traceRendererSource()}
(${traceViewerClient})();
</script>
</body>
</html>`;
}

export function uiHTML(options = {}) {
  const frameSrc = options.traceOrigin ? options.traceOrigin : "'self'";
  const connectSrc = options.wsPath ? "'self' ws: wss:" : "'self'";
  const csp = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src ${connectSrc}; frame-src ${frameSrc}`;
  const iframeAttrs = options.traceViewerUrl ? ` src="${options.traceViewerUrl}"` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Playwright Test</title>
<style>${styles}</style>
</head>
<body>
<aside>
  <div class="bar">
    <input id="filter" type="search" placeholder="Filter (e.g. text, @tag)" aria-label="Filter">
  </div>
  <button type="button" id="summary" class="filter-summary" aria-expanded="false"></button>
  <div id="filters" class="filters" hidden>
<label class="filter-entry"><input type="checkbox" id="changed">Show only changed files</label>
    <div data-testid="status-filters" id="status-filters"></div>
    <hr>
    <div data-testid="project-filters" id="project-filters"></div>
  </div>
  <div class="bar">
    <button type="button" id="run-all" title="Run all">Run all</button>
    <button type="button" id="stop" data-testid="stop-button" title="Stop">Stop</button>
    <button type="button" id="watch-all" title="Watch all" aria-pressed="false">Watch all</button>
    <button type="button" id="reload" title="Reload">Reload</button>
    <button type="button" id="collapse" title="Collapse all">Collapse all</button>
    <button type="button" id="expand" title="Expand all">Expand all</button>
    <button type="button" id="toggle-output" title="Toggle output">Output</button>
    <button type="button" id="clear-output" title="Clear output">Clear output</button>
  </div>
  <div id="tree" role="tree" data-testid="test-tree" tabindex="0"></div>
  <details>
    <summary>Testing Options</summary>
    <div class="bar">
      <label><input type="checkbox" id="max-failures">Stop on first failure</label>
    </div>
  </details>
  <details>
    <summary>Settings</summary>
    <div class="bar">
      <label><input type="checkbox" id="merge">Merge files</label>
      <label>Theme <select id="theme"><option value="light">Light mode</option><option value="dark">Dark mode</option></select></label>
    </div>
  </details>
</aside>
<main>
  <div id="status" data-testid="status-line" role="status" hidden></div>
  <iframe id="trace" name="trace-viewer" title="Test details" allow="clipboard-read; clipboard-write"${iframeAttrs} style="border:none;flex:1"></iframe>
  <div id="output" data-testid="output" hidden><pre id="output-text" role="textbox" aria-readonly="true" aria-multiline="true" aria-label="Terminal input" tabindex="0"></pre></div>
</main>
<div id="disconnected" hidden><div class="card"><span>UI Mode disconnected</span><a id="reload-link" href="">Reload the page</a></div></div>
<script type="application/json" id="ui-config">${safeJson({
  traceOrigin: options.traceOrigin,
  traceViewerUrl: options.traceViewerUrl,
  wsPath: options.wsPath,
})}</script>
<script>
${traceRendererSource()}
(${client})();
</script>
</body>
</html>`;
}

// Reuse the UI mode renderer without exposing a project file server.
export function standaloneTraceHTML(data) {
  const {actions=[],network=[],snapshots=[],console:messages=[],events=[]} = data ?? {};
  // Blood records context page lifecycle events separately from API calls.
  const calls = new Map(actions.map(action=>[action.callId,action]));
  const timeline = [];
  for (const event of events) {
    if (event.type === 'before' && calls.has(event.callId)) timeline.push(calls.get(event.callId));
    if (event.type !== 'event' || event.class !== 'BrowserContext') continue;
    if (event.method === 'page' || event.method === 'pageClosed')
      timeline.push({title:event.method==='page' ? 'Create page' : 'Close page',startTime:event.time});
  }
  const names = new Map([['BrowserContext.newPage','Create page'], ['Page.close','Close page']]);
  const steps = timeline.map(a=>({
    title: a.title || names.get(a.className+'.'+a.method) || [a.className,a.method].filter(Boolean).join('.'),
    duration: a.endTime == null ? undefined : Math.max(0, Math.round(a.endTime-a.startTime)), error:a.error,
  }));
  const payload = {standalone:true,test:{id:'trace'}, result:{steps}, traceData:{actions,network,snapshots,console:messages}};
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:">
<title>Playwright Trace Viewer</title><body>
<script type="application/json" id="trace-data">${safeJson(payload)}</script>
<script>
${traceRendererSource()}
const payload = JSON.parse(document.getElementById('trace-data').textContent);
createTraceRenderer(document, {}).render(payload);
</script></body>`;
}

export function traceRendererSource() {
  return [createSnapshotView, createActionView, createTraceRenderer].join('\n');
}
