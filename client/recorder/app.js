// The inspector is an ordinary page in a second Blood-owned browser. It shows
// recorded text as text nodes and never executes anything that was recorded.
export function installApp({languages, underTest}) {
  const byId = id => document.getElementById(id);
  const node = (name, className, text) => Object.assign(document.createElement(name), {className:className || '', textContent:text || ''});
  let model = {mode:'none'}, sources = [];
  const send = message => window.__inspector_dispatch(JSON.stringify(message));

  const chooser = byId('chooser');
  for (const {id, label, group} of languages) {
    const option = node('option', '', group ? group + ' · ' + label : label);
    option.value = id;
    chooser.append(option);
  }
  chooser.addEventListener('change', () => { send({type:'language', language:chooser.value}); render(); });
  for (const button of document.querySelectorAll('button[data-event]'))
    button.addEventListener('click', () => send({type:button.dataset.event, mode:button.dataset.mode}));
  addEventListener('keydown', event => {
    if (event.key === 'F8' && !byId('resume').disabled) { event.preventDefault(); send({type:'resume'}); }
  });
  byId('settings').addEventListener('click', () => { byId('settings-panel').hidden = !byId('settings-panel').hidden; });
  byId('auto').addEventListener('change', event => send({type:'autoAssert', value:event.target.checked}));
  byId('copy').addEventListener('click', () => navigator.clipboard?.writeText(current()?.text || ''));
  const tabs = [...document.querySelectorAll('[role=tab]')];
  for (const tab of tabs) tab.addEventListener('click', () => select(tab));
  function select(tab) {
    for (const item of tabs) {
      item.setAttribute('aria-selected', String(item === tab));
      byId(item.dataset.panel).hidden = item !== tab;
    }
  }

  // A transparent textarea receives input over an escaped, annotated copy.
  function editor(panel, type) {
    const root = panel.querySelector('.CodeMirror');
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
  function render() {
    const code = byId('source');
    code.textContent = '';
    for (const line of (current()?.text || '').split('\n')) code.append(node('div', 'source-line', line || ' '));
  }
  window.__inspector_update = next => {
    if (next.sources) {
      sources = next.sources;
      if (underTest) window.playwrightSourcesEchoForTest = sources;
    }
    model = {...model, ...next};
    if (next.title !== undefined) document.title = next.title;
    if (next.language) chooser.value = next.language;
    for (const button of document.querySelectorAll('button[data-mode]'))
      button.setAttribute('aria-pressed', String(button.dataset.mode === model.mode));
    byId('resume').disabled = !model.paused;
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
.cm-wrapper{flex:1;overflow:auto;padding:8px}pre{margin:0;font:12px ui-monospace,monospace;white-space:pre-wrap}.tabbed-pane{height:200px;border-top:1px solid #d0d7de;display:flex;flex-direction:column}
[role=tabpanel]{flex:1;min-height:0}.CodeMirror{position:relative;height:100%;width:100%}.CodeMirror textarea{position:absolute;inset:0;width:100%;height:100%;padding:8px;border:0;resize:none;background:transparent;color:transparent;caret-color:#24292f;font:12px ui-monospace,monospace}
.CodeMirror pre{padding:8px}.source-line-error-underline{text-decoration:underline wavy #cf222e}</style></head><body>
<div class="toolbar"><button data-event="mode" data-mode="recording" title="Record">Record</button>
<button data-event="mode" data-mode="inspecting" title="Pick locator">Pick locator</button>
<button data-event="mode" data-mode="assertingVisibility" title="Assert visibility">Assert visibility</button>
<button data-event="mode" data-mode="assertingText" title="Assert text">Assert text</button>
<button data-event="mode" data-mode="assertingValue" title="Assert value">Assert value</button>
<button data-event="mode" data-mode="assertingSnapshot" title="Assert snapshot">Assert snapshot</button>
<button id="copy" title="Copy">Copy</button><button id="resume" data-event="resume" title="Resume (F8)" aria-label="Resume" disabled>▶</button>
<div class="spacer"></div><label>Target: <select id="chooser" aria-label="Source chooser"></select></label>
<button data-event="clear" title="Clear">Clear</button><button id="settings" title="Settings">Settings</button></div>
<div id="settings-panel" class="toolbar" hidden><label><input id="auto" type="checkbox"> Generate assertions</label></div>
<div class="cm-wrapper"><pre id="source"></pre></div>
<div class="tabbed-pane"><div role="tablist"><button role="tab" data-panel="panel-locator" aria-selected="true">Locator</button><button role="tab" data-panel="panel-aria" aria-selected="false">Aria</button></div>
<div id="panel-locator" role="tabpanel" class="tab-locator"><div class="CodeMirror"><pre></pre><textarea spellcheck="false"></textarea></div></div>
<div id="panel-aria" role="tabpanel" class="tab-aria" hidden><div class="CodeMirror"><textarea spellcheck="false"></textarea><pre></pre></div></div></div>
</body></html>`;
