// Serialized into both viewer documents. Build nodes in the sandboxed document,
// never parse recorded markup or run scripts supplied by an archive.
export function createSnapshotView(make, snapshots, copyButton, traceOnly) {
  const panel = make('section', { class: 'snapshot-panel' });
  const bar = make('div', { style: 'display:flex;gap:4px;align-items:center;margin-bottom:6px' });
  if (traceOnly) bar.setAttribute('role', 'tablist');
  const container = make('div', { class: 'snapshot-container', style: 'max-width:100%;max-height:60vh;overflow:auto' });
  const frame = make('iframe', {
    class: 'snapshot-visible', name: 'snapshot', title: 'DOM snapshot',
    sandbox: 'allow-same-origin', style: 'display:block;border:0;background:white',
  });
  container.append(frame);
  panel.append(bar, container);

  // Reference offsets are relative to the history of one frame. Only concrete
  // nodes receive indices, in postorder. Resolve references at display time.
  const histories = new Map();
  const positions = new Map();
  const indices = new Map();
  for (const snapshot of snapshots) {
    const key = JSON.stringify([snapshot.pageId, snapshot.frameId]);
    if (!histories.has(key)) histories.set(key, []);
    const history = histories.get(key);
    positions.set(snapshot, { history, index: history.length });
    history.push(snapshot);
  }
  function indexedNodes(snapshot) {
    if (!indices.has(snapshot)) {
      const nodes = [];
      function visit(node, depth) {
        if (depth > 256) return;
        if (typeof node === 'string') nodes.push(node);
        else if (Array.isArray(node) && typeof node[0] === 'string') {
          for (let i = 2; i < node.length; i++) visit(node[i], depth + 1);
          nodes.push(node);
        }
      }
      visit(snapshot.html, 0);
      indices.set(snapshot, nodes);
    }
    return indices.get(snapshot);
  }

  const blocked = new Set(['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'base', 'link', 'portal', 'fencedframe']);
  function populate(doc, snapshot) {
    const restore = [];
    let remaining = 100000;
    function append(parent, node, source, depth) {
      if (--remaining < 0 || depth > 256) return;
      if (typeof node === 'string') { parent.append(node); return; }
      if (!Array.isArray(node)) return;
      if (Array.isArray(node[0])) {
        const [distance, index] = node[0];
        const position = positions.get(source);
        if (!Number.isInteger(distance) || distance <= 0 || !Number.isInteger(index)) return;
        const previous = position.history[position.index - distance];
        if (previous) append(parent, indexedNodes(previous)[index], previous, depth + 1);
        return;
      }
      const tag = String(node[0]).toLowerCase();
      if (typeof node[0] !== 'string' || !/^[a-z][a-z0-9-]*$/.test(tag) || blocked.has(tag)) return;
      const attrs = node[1] && typeof node[1] === 'object' && !Array.isArray(node[1]) ? node[1] : {};
      if (tag === 'meta' && Object.entries(attrs).some(([key, value]) =>
        key.toLowerCase() === 'http-equiv' && !/^content-type$/i.test(value))) return;
      const sheet = tag === 'template' && typeof attrs.__playwright_style_sheet_ === 'string';
      const svg = tag === 'svg' || parent.namespaceURI === 'http://www.w3.org/2000/svg';
      const element = svg ? doc.createElementNS('http://www.w3.org/2000/svg', node[0]) : doc.createElement(sheet ? 'style' : tag);
      for (const [key, value] of Object.entries(attrs)) {
        const name = key.toLowerCase();
        if (!/^[a-z][a-z0-9_:.-]*$/.test(name) || name.startsWith('on')) continue;
        if (['href', 'xlink:href', 'action', 'formaction', 'ping', 'srcdoc', 'srcset', 'autofocus'].includes(name)) {
          if (name === 'href' && (tag === 'a' || tag === 'area')) element.setAttribute('role', 'link');
          continue;
        }
        if (name === 'src' && !/^data:image\//i.test(value)) continue;
        if (tag === 'meta' && name === 'charset') element.setAttribute(name, 'utf-8');
        else if (tag === 'meta' && name === 'content' && attrs['http-equiv']) element.setAttribute(name, 'text/html; charset=utf-8');
        else element.setAttribute(svg ? key : name, String(value));
      }
      if (sheet) element.textContent = attrs.__playwright_style_sheet_;
      let target = tag === 'template' && !sheet && !svg ? element.content : element;
      if (tag === 'template' && attrs.__playwright_shadow_root_ === 'open' && parent.attachShadow) {
        try { target = parent.attachShadow({ mode: 'open' }); } catch { return; }
      } else parent.append(element);
      for (let i = attrs === node[1] ? 2 : 1; i < node.length && remaining > 0; i++)
        append(target, node[i], source, depth + 1);
      if (tag === 'input' || tag === 'textarea' || tag === 'option' || Object.keys(attrs).some(k => k.startsWith('__playwright_')))
        restore.push([element, attrs]);
    }
    const root = doc.createDocumentFragment();
    append(root, snapshot.html, snapshot, 0);
    if (root.firstElementChild?.localName === 'html') doc.documentElement.replaceWith(root.firstElementChild);
    else doc.body.replaceChildren(root);
    for (const [el, attrs] of restore) {
      if (el.localName === 'input' && el.type === 'file') continue;
      if (['input', 'textarea'].includes(el.localName) && attrs.__playwright_value_ !== undefined) el.value = attrs.__playwright_value_;
      if (el.localName === 'input' && attrs.__playwright_checked_ !== undefined) el.checked = attrs.__playwright_checked_ === 'true';
      if (el.localName === 'option' && attrs.__playwright_selected_ !== undefined) el.selected = attrs.__playwright_selected_ === 'true';
      if (attrs.__playwright_scroll_top_) el.scrollTop = Number(attrs.__playwright_scroll_top_);
      if (attrs.__playwright_scroll_left_) el.scrollLeft = Number(attrs.__playwright_scroll_left_);
      if (attrs.__playwright_target__ !== undefined && el.style) el.style.outline = '2px solid #e24';
      if (attrs.__playwright_popover_open_ === 'true' && el.popover != null && el.isConnected) el.showPopover();
      if (typeof el.showModal === 'function' && el.isConnected && attrs.__playwright_dialog_open_ === 'modal') {
        el.removeAttribute('open');
        el.showModal();
      }
    }
  }

  function show(snapshot, phase, select) {
    panel.hidden = !snapshot;
    if (!snapshot) { frame.onload = null; frame.removeAttribute('srcdoc'); return; }
    bar.replaceChildren(...['before', 'action', 'after'].map((key, i) => make('button', {
      type: 'button', onclick: () => select(key),
      ...(traceOnly ? { role: 'tab', 'aria-selected': String(phase === key) } : { 'aria-pressed': String(phase === key) }),
    }, ['Before', 'Action', 'After'][i])));
    if (snapshot.frameUrl) bar.append(make('span', { class: 'browser-frame-address-bar', style: 'overflow:auto;white-space:nowrap' },
      String(snapshot.frameUrl), copyButton(snapshot.frameUrl)));
    const size = (n, fallback) => Number.isInteger(n) && n > 0 && n <= 16384 ? n + 'px' : fallback;
    container.style.width = frame.style.width = size(snapshot.viewport?.width, '100%');
    frame.style.height = size(snapshot.viewport?.height, '220px');
    const doctype = /^[a-z][\w.-]*$/i.test(snapshot.doctype || '') ? snapshot.doctype : 'html';
    frame.onload = () => populate(frame.contentDocument, snapshot);
    frame.srcdoc = '<!doctype ' + doctype + '><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src \'unsafe-inline\'; img-src data:; form-action \'none\'; base-uri \'none\'"><body>';
  }
  return { panel, show };
}
