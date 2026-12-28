// The inspector is an ordinary page in a second Blood-owned browser. It shows
// recorded text as text nodes and never executes anything that was recorded.
export function installApp({languages, underTest}) {
  const byId = id => document.getElementById(id);
  const node = (name, className, text) => Object.assign(document.createElement(name), {className:className || '', textContent:text || ''});
  const collapse = text => String(text ?? '').replace(/\r?\n/g, '\\n');
  let model = {mode:'none'}, sources = [], sourceFiles = [], calls = [], selectedSource = '', userChoseLanguage = false;
  const send = message => window.__inspector_dispatch(JSON.stringify(message));

  const chooser = byId('chooser');
  function rebuildChooser() {
    const previous = selectedSource || chooser.value;
    chooser.textContent = '';
    for (const {file} of sourceFiles) {
      const option = node('option', '', file.split(/[/\\]/).pop() || file);
      option.value = file;
      chooser.append(option);
    }
    for (const {id, label, group} of languages) {
      const option = node('option', '', group ? group + ' · ' + label : label);
      option.value = id;
      chooser.append(option);
    }
    if (previous && [...chooser.options].some(o => o.value === previous)) chooser.value = previous;
  }
  rebuildChooser();
  chooser.addEventListener('change', () => {
    selectedSource = chooser.value;
    const isFile = sourceFiles.some(f => f.file === chooser.value);
    userChoseLanguage = !isFile;
    if (!isFile) send({type:'language', language:chooser.value});
    render();
  });
  for (const button of document.querySelectorAll('button[data-event]'))
    button.addEventListener('click', () => {
      if (button.dataset.mode === 'recording') userChoseLanguage = true;
      send({type:button.dataset.event, mode:button.dataset.mode});
    });
  addEventListener('keydown', event => {
    if (event.key === 'F8' && !byId('resume').disabled) { event.preventDefault(); send({type:'resume'}); }
    else if (event.key === 'F10' && !byId('step').disabled) { event.preventDefault(); send({type:'step'}); }
  });
  byId('settings').addEventListener('click', () => { byId('settings-panel').hidden = !byId('settings-panel').hidden; });
  byId('auto').addEventListener('change', event => send({type:'autoAssert', value:event.target.checked}));
  byId('copy').addEventListener('click', () => navigator.clipboard?.writeText(current()?.text || ''));
  const tabs = [...document.querySelectorAll('[role=tab]')];
  for (const tab of tabs) tab.addEventListener('click', () => select(tab));
  function select(tab) {
    for (const item of tabs) {
      const active = item === tab;
      item.setAttribute('aria-selected', String(active));
      const panel = byId(item.dataset.panel);
      panel.hidden = !active;
      const cm = panel.querySelector('.CodeMirror, .CodeMirror-inactive');
      if (cm) cm.className = active ? 'CodeMirror' : 'CodeMirror-inactive';
    }
  }

  // A transparent textarea receives input over an escaped, annotated copy.
  function editor(panel, type) {
    const root = panel.querySelector('.CodeMirror, .CodeMirror-inactive');
    const area = root.querySelector('textarea');
    const view = root.querySelector('pre');
    let shown, timer;
    function paint(error) {
      view.textContent = '';
      if (!error) return view.append(area.value);
      view.append(area.value.slice(0, error.start), node('span', 'source-line-error-underline', area.value.slice(error.start) || ' '));
      view.lastChild.title = error.message;
    }
    area.addEventListener('input', () => {
      paint();
      clearTimeout(timer);
      timer = setTimeout(() => send({type, text:area.value}), 50);
    });
    return {
      set(value) {
        if (value === undefined || value === shown) return;
        shown = value;
        area.value = value;
        paint();
      },
      error(info) { paint(info && info.text === area.value ? info : undefined); },
    };
  }
  const locator = editor(byId('panel-locator'), 'locator');
  const aria = editor(byId('panel-aria'), 'aria');

  const current = () => sources.find(source => source.id === chooser.value);
  const currentFile = () => sourceFiles.find(item => item.file === chooser.value);
  function renderCalls() {
    const container = byId('call-log');
    if (!container) return;
    container.textContent = '';
    for (const call of calls) {
      const entry = node('div', 'call-log-call');
      const headerText = collapse(call.title) + (call.duration !== undefined ? '— ' + call.duration + 'ms' : '');
      entry.append(node('div', 'call-log-call-header', headerText));
      if (call.status !== 'success') {
        for (const msg of call.logs || []) {
          entry.append(node('div', 'call-log-message', collapse(msg)));
        }
      }
      if (call.error) {
        const rawErr = collapse(String(call.error).split('\n')[0]);
        const errText = rawErr.replace(/^[a-zA-Z]+:\s+(?=(?:Error|TimeoutError|TypeError|RangeError):)/, '');
        entry.append(node('div', 'call-log-message error', errText));
      }
      container.append(entry);
    }
  }
  function render() {
    const code = byId('source');
    code.textContent = '';
    const file = currentFile();
    if (file) {
      const pausedLines = new Set();
      const runningLines = new Set();
      const errorLines = new Set();
      for (const call of calls) {
        if (call.location?.file !== file.file || !call.location?.line) continue;
        if (call.paused) pausedLines.add(call.location.line);
        else if (call.status === 'running') runningLines.add(call.location.line);
        else if (call.status === 'error') errorLines.add(call.location.line);
      }
      const lines = (file.text || '').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const lineNo = i + 1;
        const text = lines[i] || ' ';
        const classes = ['source-line'];
        if (pausedLines.has(lineNo)) classes.push('source-line-paused');
        else if (errorLines.has(lineNo)) classes.push('source-line-error');
        else if (runningLines.has(lineNo)) classes.push('source-line-running');
        const lineEl = node('div', classes.join(' '), '');
        if (errorLines.has(lineNo)) {
          lineEl.append(node('span', 'source-line-error-underline', text));
        } else {
          // Wrap in a child span so selectors like `.source-line-paused :has-text(...)` match.
          lineEl.append(node('span', '', text));
        }
        code.append(lineEl);
      }
    } else {
      for (const line of (current()?.text || '').split('\n')) code.append(node('div', 'source-line', line || ' '));
    }
    renderCalls();
  }
  window.__inspector_update = next => {
    if (next.sources) {
      sources = next.sources;
      if (underTest) window.playwrightSourcesEchoForTest = sources;
    }
    if (Array.isArray(next.sourceFiles)) {
      sourceFiles = next.sourceFiles;
      rebuildChooser();
    }
    if (Array.isArray(next.calls)) {
      calls = next.calls;
    }
    model = {...model, ...next};
    if (next.title !== undefined) document.title = next.title;
    if (next.mode === 'recording') {
      userChoseLanguage = true;
      selectedSource = next.language || model.language || 'playwright-test';
      chooser.value = selectedSource;
    } else if (next.pausedLocation?.file && !userChoseLanguage && sourceFiles.some(f => f.file === next.pausedLocation.file)) {
      selectedSource = next.pausedLocation.file;
      chooser.value = selectedSource;
    } else if (next.language && (userChoseLanguage || !selectedSource || !sourceFiles.some(f => f.file === selectedSource))) {
      selectedSource = next.language;
      chooser.value = next.language;
    }
    for (const button of document.querySelectorAll('button[data-mode]'))
      button.setAttribute('aria-pressed', String(button.dataset.mode === model.mode));
    byId('resume').disabled = !model.paused;
    byId('step').disabled = !model.paused;
    locator.set(next.locator);
    aria.set(next.ariaSnapshot);
    if ('locatorError' in next) locator.error(next.locatorError);
    if ('ariaError' in next) aria.error(next.ariaError);
    render();
  };
}

export const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Playwright Inspector</title><style>
*{box-sizing:border-box}html,body{height:100%}body{margin:0;display:flex;flex-direction:column;font:13px system-ui,sans-serif;color:#24292f}
[hidden]{display:none!important}.toolbar{display:flex;gap:4px;padding:6px;border-bottom:1px solid #d0d7de;align-items:center}
button,select{font:inherit;padding:4px 8px}button[aria-pressed=true]{background:#cf222e;color:#fff}.spacer{flex:1}
.cm-wrapper{flex:1;overflow:auto;padding:8px}pre{margin:0;font:12px ui-monospace,monospace;white-space:pre-wrap}
.source-line{min-height:1.4em}.source-line-paused{background:#fff8c5}.source-line-running{background:#ddf4ff}.source-line-error{background:#ffebe9}
.call-log{max-height:180px;overflow:auto;border-top:1px solid #d0d7de;padding:4px 8px;font:12px ui-monospace,monospace}
.call-log-call{padding:2px 0}.call-log-call-header{font-weight:600}.call-log-message{padding-left:12px;color:#57606a}.call-log-message.error{color:#cf222e}
.tabbed-pane{height:200px;border-top:1px solid #d0d7de;display:flex;flex-direction:column}
[role=tabpanel]{flex:1;min-height:0}.CodeMirror{position:relative;height:100%;width:100%}.CodeMirror textarea{position:absolute;inset:0;width:100%;height:100%;padding:8px;border:0;resize:none;background:transparent;color:transparent;caret-color:#24292f;font:12px ui-monospace,monospace}
.CodeMirror pre{padding:8px}.source-line-error-underline{text-decoration:underline wavy #cf222e}</style></head><body>
<div class="toolbar"><button data-event="mode" data-mode="recording" title="Record">Record</button>
<button data-event="mode" data-mode="inspecting" title="Pick locator">Pick locator</button>
<button data-event="mode" data-mode="assertingVisibility" title="Assert visibility">Assert visibility</button>
<button data-event="mode" data-mode="assertingText" title="Assert text">Assert text</button>
<button data-event="mode" data-mode="assertingValue" title="Assert value">Assert value</button>
<button data-event="mode" data-mode="assertingSnapshot" title="Assert snapshot">Assert snapshot</button>
<button id="copy" title="Copy">Copy</button><button id="resume" data-event="resume" title="Resume (F8)" aria-label="Resume" disabled>▶</button>
<button id="step" data-event="step" title="Step over (F10)" aria-label="Step over" disabled>⏭</button>
<div class="spacer"></div><label>Target: <select id="chooser" aria-label="Source chooser"></select></label>
<button data-event="clear" title="Clear">Clear</button><button id="settings" title="Settings">Settings</button></div>
<div id="settings-panel" class="toolbar" hidden><label><input id="auto" type="checkbox"> Generate assertions</label></div>
<div class="cm-wrapper"><pre id="source"></pre></div>
<div class="call-log" id="call-log"></div>
<div class="tabbed-pane"><div role="tablist"><button role="tab" data-panel="panel-locator" aria-selected="true">Locator</button><button role="tab" data-panel="panel-aria" aria-selected="false">Aria</button></div>
<div id="panel-locator" role="tabpanel" class="tab-locator"><div class="CodeMirror"><pre></pre><textarea spellcheck="false"></textarea></div></div>
<div id="panel-aria" role="tabpanel" class="tab-aria" hidden><div class="CodeMirror-inactive"><textarea spellcheck="false"></textarea><pre></pre></div></div></div>
</body></html>`;
