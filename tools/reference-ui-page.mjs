// Inline UI mode page. The client function is serialized into the document, so it
// must not reference anything outside its own body. Report strings only reach the
// DOM through textContent, attributes and form values.

const styles = `
  :root { color-scheme: light; --bg:#fff; --fg:#222; --line:#ddd; --sel:#cce5ff; --dim:#777; }
  :root[data-theme=dark] { color-scheme: dark; --bg:#1e1e1e; --fg:#ddd; --line:#444; --sel:#094771; --dim:#999; }
  body { margin:0; font:13px sans-serif; background:var(--bg); color:var(--fg); display:flex; height:100vh; }
  [hidden] { display:none !important; }
  aside { width:420px; border-right:1px solid var(--line); display:flex; flex-direction:column; min-height:0; }
  main { flex:1; display:flex; flex-direction:column; min-width:0; }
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
  .ui-mode-tree-item-title { flex:1; overflow:hidden; text-overflow:ellipsis; }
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
  #output { flex:1; overflow:auto; margin:0; padding:8px; white-space:pre-wrap; }
`;

function client() {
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
    tests: [], projects: [], enabled: new Set(), results: new Map(), running: new Set(),
    expanded: new Map(), selected: null, status: new Set(), busy: false, merge: false,
    summary: '', output: '',
  };
  const watched = new Set();
  let changed = false;
  let sources = {}, fixtureOrigin;
  let visible = [];
  let rows = [];

  const plain = text => String(text).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '');
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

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
          const path = prefix + spec.file;
          const titles = [...parents, { title: spec.title, line: spec.line || 0 }];
          tests.push({
            id: JSON.stringify([project, path, titles.map(t => t.title), spec.line, test.repeatEachIndex]),
            project, path, location:{file:dir + '/' + spec.file, line:spec.line, column:spec.column}, file: spec.file, titles, tags: (spec.tags || []).map(t => t.replace(/^@/, '')), test,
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
      const location = error.location || {file:root + '/' + file, line, column:1};
      const syntax = error.message.match(/Expected '([^']+)', got '([^']+)'/);
      const message = syntax ? 'Expected "' + syntax[1] + '" but found "' + syntax[2] + '"' : error.message.split('\n')[0];
      const related = tests.filter(t => t.path === file);
      if (related.length) for (const test of related) test.diagnostic = {location, message};
      else tests.push({id:file, path:file, file, project:'', titles:[], tags:[], test:{}, location, diagnostic:{location, message}});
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
    return { status, duration: last.duration, steps:last.steps, attachments:last.attachments, annotations:last.annotations ?? test.annotations };
  }

  const statusOf = test => state.results.get(test.id)?.status;

  function matches(test) {
    if (state.projects.length && !state.enabled.has(test.project)) return false;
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
    const multiple = state.enabled.size > 1;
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
      if (multiple) child(node, 'project:' + test.project, { title: test.project, line: 0, tags: [] }).tests.push(test);
    }
    let roots = [...top.children.values()];
    // Folders shared by every file carry no information.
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
    return depth === 0 || !!$('filter').value.trim();
  }

  function setExpanded(node, value, deep) {
    state.expanded.set(node.id, value);
    if (deep) for (const next of node.children.values()) setExpanded(next, value, true);
  }

  function details(node) {
    const doc = $('trace').contentDocument;
    const test = node?.tests[0];
    if (!test || !doc?.body) return;
    const result = state.results.get(test.id);
    const style = doc.createElement('style');
    style.textContent = [
      'body{margin:0;color:#242830;font:13px system-ui}',
      'button{float:right;border:1px solid #ccd3de;border-radius:4px;background:white;padding:4px 7px;color:#234669;cursor:pointer}',
      'section,[role=tree]{padding:14px 16px;border-bottom:1px solid #dde3eb}',
      '[role=tree]{color:#5e6876;background:#f7f9fc}',
      'pre{font:13px/1.8 ui-monospace,monospace;overflow:auto}',
      'pre span{display:inline-block;color:#667085;min-width:3ch;text-align:right;padding-right:14px;user-select:none}',
      '.source-line-running{background:#e5f1ff}',
    ].join('');
    doc.head.replaceChildren(style);
    const open = make('button', { title:'Open in VS Code', onclick:() => window.__logForTest?.({method:'open', params:{location:test.location}}) }, 'Open in VS Code');
    open.hidden = !window.__logForTest;
    const actions = make('div', {'data-testid':'actions-tree', role:'tree'});
    if (!result) actions.textContent = 'Did not run';
    const attachments = make('section', {class:'tab-attachments attachments-tab', role:'tabpanel', 'aria-label':'Attachments'});
    const strip = make('div', {});
    const controls = new Map();
    function linked(text) {
      const row = make('span', {});
      const pattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s]+)/g;
      let start = 0;
      for (const match of text.matchAll(pattern)) {
        const href = match[2] || match[3];
        const link = make('a', {href, target:'_blank', rel:'noopener noreferrer'}, match[1] || href);
        link.onclick = event => {
          event.preventDefault();
          event.stopPropagation();
          const url = URL.parse(href);
          if (!url || url.origin !== fixtureOrigin || url.username || url.password) return;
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
        strip.append(make('img', {class:'film-strip-frame', width:150, alt:item.name, src:'data:image/png;base64,' + item.body}));
        continue;
      }
      const body = make('pre', {});
      body.hidden = true;
      const button = make('button', {'aria-label':item.name, onclick:() => body.hidden = !body.hidden}, linked(item.name));
      controls.set(item.name, button);
      const title = make('div', {class:'expandable-title', style:'display:flex;gap:8px;padding:4px'}, button);
      if (item.body !== undefined) {
        title.append(make('a', {download:item.name, href:'data:application/octet-stream;base64,' + item.body}, 'download'));
        if (item.contentType.startsWith('text/')) {
          const bytes = Uint8Array.from(atob(item.body), c => c.charCodeAt(0));
          body.append(linked(new TextDecoder().decode(bytes)));
        }
      }
      attachments.append(title, body);
    }
    function addSteps(steps) {
      for (const step of steps ?? []) {
        const row = make('div', {role:'treeitem'}, step.title + (step.duration ?? 0) + 'ms');
        for (const index of step.attachmentIndices ?? []) {
          const name = result.attachments[index]?.name;
          if (!controls.has(name)) continue;
          row.append(make('button', {'aria-label':'Open Attachment', onclick:() => {
            show(attachments);
            controls.get(name).scrollIntoView({block:'center'});
          }}, '↗'));
        }
        actions.append(row);
        addSteps(step.steps);
      }
    }
    addSteps(result?.steps);
    const filename = make('strong', {class:'source-tab-file-name'}, test.file);
    const code = make('pre', {class:'CodeMirror CodeMirror-code', 'data-testid':'source-code-mirror'});
    const location = test.diagnostic?.location ?? test.location;
    const lines = (sources[test.path] ?? sources[test.file] ?? '').split('\n');
    lines.forEach((text, i) => code.append(make('div', {class:i+1 === location.line ? 'source-line-running' : ''}, make('span', {'aria-hidden':'true'}, String(i+1)), text)));
    if (test.diagnostic) code.append(make('div', {class:'CodeMirror-linewidget'}, test.diagnostic.message));
    const annotations = make('section', {class:'annotations-tab'});
    annotations.hidden = true;
    for (const {type, description} of result?.annotations ?? test.test.annotations ?? []) {
      const row = make('p', {class:'annotation-item'}, make('strong', {}, type), ' ');
      for (const piece of (description ?? '').split(/(https?:\/\/[^\s]+)/g)) {
        const link = /^https?:\/\//.test(piece);
        row.append(link ? make('a', {href:piece, rel:'noreferrer', target:'_blank'}, piece) : piece);
      }
      annotations.append(row);
    }
    const source = make('section', {'data-testid':'source-code'}, filename, ' ', open, code);
    function show(tab) {
      for (const pane of [attachments, annotations, source]) pane.hidden = pane !== tab;
    }
    show(source);
    const tabs = make('section', {role:'tablist'},
      make('button', {role:'tab', onclick:() => show(annotations)}, 'Annotations'),
      make('button', {role:'tab', onclick:() => show(source)}, test.diagnostic ? make('span', {}, 'Source', make('sup', {}, '1')) : 'Source'),
      make('button', {role:'tab', onclick:() => show(attachments)}, 'Attachments'));
    tabs.style.display = 'flex';
    tabs.style.gap = '6px';
    doc.body.replaceChildren(strip, actions, tabs, source, annotations, attachments);
  }

  function select(node) {
    state.selected = node.id;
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
    const run = button('Run', '▶', { onclick: event => { event.stopPropagation(); state.selected = node.id; runTests(node.tests); } });
    run.disabled = state.busy;
    const actions = make('span', { class: 'actions', ondblclick: event => event.stopPropagation() }, run,
      button('Show source', '↗', { onclick:event => {event.stopPropagation(); select(node);} }),
      button('Watch', make('span', {class:'codicon-eye'}, '◉'), { class:'toolbar-button eye' + (watched.has(node.id) ? ' toggled' : ''),
        onclick:event => {
          event.stopPropagation();
          if (watched.has(node.id)) watched.delete(node.id);
          else watched.add(node.id);
          select(node);
        } }));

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

  function render() {
    visible = state.tests.filter(matches);
    rows = [];
    const scroll = $('tree').scrollTop;
    $('tree').replaceChildren(...sorted(buildTree()).map(node => renderNode(node, 0)));
    $('tree').scrollTop = scroll;
    $('summary').textContent = 'Status: ' + (statuses.filter(s => state.status.has(s)).join(' ') || 'all') +
      (state.projects.length ? ' Projects: ' + state.projects.filter(p => state.enabled.has(p)).join(' ') : '');
    $('stop').disabled = !state.running.size;
    $('run-all').disabled = state.busy || !visible.length;
    $('reload').disabled = state.busy;
    $('status').hidden = !state.summary;
    $('status').textContent = state.summary;
    $('output').textContent = $('output').hidden ? '' : state.output;
  }

  // Selects exactly the requested tests. An empty request means the whole suite.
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

  async function json(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) throw Error(url + ' failed with HTTP ' + response.status + ': ' + await response.text());
    return response.json();
  }

  const errorsOf = report => (report.errors || []).map(e => plain(e.message || e.stack || '')).join('\n');

  async function runTests(targets) {
    if (state.busy || !targets.length) return;
    targets = targets.filter(t => t.titles.length);
    if (!targets.length) return;
    const body = request(targets);
    state.busy = true;
    state.running = new Set(targets.map(t => t.id));
    for (const id of state.running) state.results.delete(id);
    state.summary = 'Running…';
    render();
    try {
      await window.__logForTest?.({method:'runTests', params:body});
      await json('/run', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      let data;
      for (;;) {
        await new Promise(resolve => setTimeout(resolve, 100));
        data = await json('/progress');
        if (data.error) throw Error(data.error);
        if (data.report) break;
        for (const event of data.progress) {
          const target = targets.find(t => event.file.endsWith('/' + t.path) && t.titles.map(t => t.title).join(' › ') === event.title);
          if (!target) continue;
          if (event.status === 'running') state.active = target.id;
          else {
            state.results.set(target.id, event);
            state.running.delete(target.id);
          }
        }
        const completed = data.progress.filter(e => e.status !== 'running').length;
        const summary = statuses.map(s => [s, data.progress.filter(v => v.status === s).length])
          .filter(([,n]) => n).map(([s,n]) => n + ' ' + s);
        state.summary = 'Running ' + completed + '/' + targets.length + ' (' + Math.floor(100 * completed / targets.length) + '%)' +
          (summary.length ? ' — ' + summary.join(', ') : '');
        render();
      }
      const { report, output } = data;
      const ran = collect(report);
      const counts = { passed: 0, failed: 0, skipped: 0 };
      let done = 0;
      for (const entry of ran) {
        const result = resultOf(entry.test);
        if (!result) continue;
        state.results.set(entry.id, result);
        counts[result.status]++;
        done++;
      }
      const parts = statuses.filter(s => counts[s]).map(s => counts[s] + ' ' + s);
      state.summary = ran.length ? done + '/' + ran.length + ' (' + Math.floor(done * 100 / ran.length) + '%)' +
        (parts.length ? ' — ' + parts.join(', ') : '') : 'No tests were run';
      const text = plain(output || '');
      const errors = errorsOf(report);
      state.output += text + (errors && !text.includes(errors) ? '\n' + errors : '') + '\n';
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
    details(rows.find(row => row.node.id === state.selected)?.node);
    if (!state.selected) {
      const failed = rows.find(r => !r.node.children.size && r.node.tests.some(t => statusOf(t) === 'failed'));
      if (failed) select(failed.node);
    }
    if (changed) await refresh();
  }

  function projectFilters() {
    $('project-filters').replaceChildren(...state.projects.map(name => {
      const box = make('input', {
        type: 'checkbox',
        onchange: () => { state.enabled[box.checked ? 'add' : 'delete'](name); render(); },
      });
      box.checked = state.enabled.has(name);
      return make('label', { class: 'filter-entry' }, box, name);
    }));
  }

  async function load() {
    state.busy = true;
    state.results.clear();
    state.summary = '';
    state.output = '';
    render();
    try {
      // Accept a whole report, a {report} wrapper or a bare suites array.
      const data = await json($('changed').checked ? '/list?changed' : '/list');
      const report = Array.isArray(data) ? { suites: data } : data.report || data;
      sources = data.sources || {};
      fixtureOrigin = data.fixtureOrigin;
      state.tests = collect(report);
      const names = report.config?.projects?.map(p => p.name) || state.tests.map(t => t.project);
      state.projects = [...new Set(names)].filter(Boolean);
      for (const name of state.enabled) if (!state.projects.includes(name)) state.enabled.delete(name);
      if (!state.enabled.size && state.projects.length) state.enabled.add(state.projects[0]);
      state.output = errorsOf(report);
      if (state.output) state.output += '\n';
    } catch (error) {
      state.tests = [];
      state.output = error.message + '\n';
      $('output').hidden = false;
    }
    state.busy = false;
    projectFilters();
    render();
  }

  $('status-filters').replaceChildren(...statuses.map(name => {
    const box = make('input', {
      type: 'checkbox',
      onchange: () => { state.status[box.checked ? 'add' : 'delete'](name); render(); },
    });
    return make('label', { class: 'filter-entry' }, box, name);
  }));
  $('summary').onclick = () => {
    $('filters').hidden = !$('filters').hidden;
    $('summary').setAttribute('aria-expanded', String(!$('filters').hidden));
  };
  $('filter').oninput = render;
  $('run-all').onclick = () => runTests(visible);
  let watchAll = false;
  const changes = new Set();
  $('watch-all').onclick = () => {
    watchAll = !watchAll;
    $('watch-all').setAttribute('aria-pressed', String(watchAll));
  };
  $('stop').onclick = () => json('/stop', {method:'POST'});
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
  $('reload').onclick = load;
  $('collapse').onclick = () => { state.selected = null; for (const root of buildTree()) setExpanded(root, false, true); render(); };
  $('expand').onclick = () => { for (const root of buildTree()) setExpanded(root, true, true); render(); };
  $('toggle-output').onclick = () => { $('output').hidden = !$('output').hidden; render(); };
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
      event.preventDefault();
      $(event.shiftKey ? 'stop' : 'run-all').click();
    } else if (event.ctrlKey && event.code === 'Backquote') {
      event.preventDefault();
      $('toggle-output').click();
    }
  }
  window.addEventListener('keydown', shortcut);
  $('trace').contentWindow.addEventListener('keydown', shortcut);
  const placeholder = make('div', {'data-testid':'actions-tree', tabindex:0}, 'Select a test to view its actions');
  placeholder.style.cssText = 'font:13px system-ui;color:#58606e;padding:12px';
  $('trace').contentDocument.body.append(placeholder);
  load();
}

export function uiHTML() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'">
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
  </div>
  <div id="tree" role="tree" data-testid="test-tree" tabindex="0"></div>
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
  <iframe id="trace" name="trace-viewer" title="Test details" style="border:none;flex:1"></iframe>
  <pre id="output" data-testid="output" hidden></pre>
</main>
<script>(${client})();</script>
</body>
</html>`;
}
