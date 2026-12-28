// Runs in every frame of a recorded context. `InjectedScript` is the DOM helper
// already compiled into the Blood driver. All other code here is the recorder.
export function installRecorder(InjectedScript, options) {
  const key = Symbol.for(options.key ?? 'blood.recorder');
  if (window[key]?.document === document) return;
  const dom = new InjectedScript(window, {
    isUnderTest:options.underTest, sdkLanguage:'javascript', browserName:options.browserName, frameSeq:0,
    testIdAttributeName:options.testId, stableRafCount:1, customEngines:[],
  });
  // The recorder also serves console queries while the debugger is running.
  // install() preserves an existing window.playwright supplied by the page.
  dom.consoleApi.install();
  const {builtins} = dom.utils;
  const binding = window[options.binding];
  const send = message => Promise.resolve(binding?.(JSON.stringify(message))).catch(() => {});
  const testLog = text => { if (options.underTest) console.error(text); };
  const isTop = (() => { try { return !window.frameElement; } catch { return true; } })();
  const overlay = dom.createHighlight();
  const glass = overlay._glassPaneElement;
  let state = {mode:'none', ui:false};
  let hovered, active, pressed, menu, dialog, toolbar;
  let performing = false, swallow = false, previousTree;

  const isRecording = () => state.mode === 'recording';
  const isPicking = () => state.mode === 'inspecting' || state.mode.startsWith('asserting');
  const generate = (element, extra) => dom.generateSelector(element, {testIdAttributeName:options.testId, ...extra});
  const quoted = text => '"' + text.replace(/["\\]/g, c => '\\' + c) + '"';

  function describe(element, noText = false) {
    if (!element?.isConnected || element.nodeType !== 1) return null;
    // A tooltip repeats the text of its target and would make it look ambiguous.
    const tooltips = overlay._renderedEntries.map(entry => entry.tooltipElement).filter(item => item?.isConnected);
    for (const item of tooltips) item.remove();
    try {
      // The edited text must not become a part of its own locator.
      const {selector, elements} = generate(element, {noText:noText || element.isContentEditable});
      return {element, selector, target:elements[0] || element};
    } catch { return null; }
    finally { for (const item of tooltips) overlay.appendChild(item); }
  }
  function ownerSelector(frame) {
    for (const name of options.testId.split(',')) {
      const value = frame.getAttribute(name);
      const selector = '[' + name + '=' + quoted(value || '') + ']';
      if (value && document.querySelectorAll(selector).length === 1) return selector;
    }
    return generate(frame).selector;
  }
  function count(view, selector) {
    let total = 0;
    try { total = view[key].matches(selector); } catch {}
    for (let i = 0; i < view.frames.length; i++) total += count(view.frames[i], selector);
    return total;
  }
  // Address the element from the main frame. A selector which is unique in all
  // frames is shorter than a chain of two or more frame owners.
  function qualify(selector) {
    const owners = [];
    try {
      for (let view = window; view.frameElement; view = view.parent)
        owners.unshift(view.parent[key].ownerSelector(view.frameElement));
    } catch { return selector; }
    if (owners.length > 1 && count(window.top, selector) === 1) return 'internal:control=any-frame >> ' + selector;
    return [...owners, selector].join(' >> internal:control=enter-frame >> ');
  }

  function show(model, tooltip = true) {
    if (!state.ui && state.mode !== 'inspecting') return;
    const color = state.mode === 'recording' ? '#dc6f6f7f' : isPicking() && state.mode !== 'inspecting' ? '#8acae480' : '#6fa8dc7f';
    overlay.updateHighlight(model ? [{element:model.target, color, tooltipText:tooltip ? dom.utils.asLocator(state.language || 'javascript', model.selector) : undefined}] : []);
  }
  function clear() { hovered = undefined; overlay.clearHighlight(); }

  // Compare the accessible tree at two consecutive actions to propose one check.
  function proposeAssertion() {
    if (!state.autoAssert || !document.body) return;
    const tree = dom.utils.generateAriaTree(document.body, {mode:'autoexpect'}).root;
    const element = previousTree && dom.utils.findNewElement(previousTree, tree);
    previousTree = tree;
    const model = element && describe(element);
    if (model) send({type:'action', automatic:true, action:{name:'assertVisible', selector:qualify(model.selector)}});
  }
  function record(action, model) {
    if (action.name !== 'fill') proposeAssertion();
    const extra = {};
    if (state.api) {
      try {
        dom.ariaSnapshot(document.body, {mode:'ai'});
        extra.ariaSnapshot = dom.ariaSnapshot(model.target, {mode:'ai'});
        extra.ref = /\[ref=([^\]]+)\]/.exec(extra.ariaSnapshot)?.[1];
      } catch {}
    }
    send({type:'action', action:{...action, selector:qualify(model.selector)}, ...extra});
    // Let the page handle this event before looking at the result.
    builtins.setTimeout(() => {
      if (hovered && !hovered.element.isConnected) clear();
      if (active && !active.element.isConnected) active = undefined;
      if (toolbar || overlay._renderedEntries.length) showOverlay();
      if (options.underTest) {
        const focus = describe(document.activeElement);
        testLog('Action performed for test: ' + JSON.stringify({
          hovered:hovered ? hovered.selector : null,
          active:focus && document.activeElement !== document.body ? focus.selector : null,
        }));
      }
    }, 0);
  }

  const inGlass = event => event.composedPath().includes(glass);
  const deep = event => event.composedPath()[0];
  const modifiers = e => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
  const consume = event => { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); };
  const checkable = element => element?.nodeName === 'INPUT' && ['checkbox','radio'].includes(element.type);
  // These controls report a more useful event than the click.
  const hasOwnEvent = element => ['SELECT','OPTION','OPTGROUP'].includes(element.nodeName) ||
    (element.nodeName === 'INPUT' && ['file','range','date','time','datetime-local','month','week','color'].includes(element.type));

  function pick(element) {
    const {mode} = state;
    // The snapshot itself verifies the text.
    const model = describe(element, mode === 'assertingSnapshot');
    if (!model) return;
    const selector = qualify(model.selector);
    let action;
    if (mode === 'inspecting') {
      if (!state.continuousPick) setMode(state.recordAfterPick ? 'recording' : 'standby');
      clear();
      let ariaSnapshot = '';
      try { ariaSnapshot = dom.ariaSnapshot(model.target, {mode:'default'}); } catch {}
      api.pendingPick = send({type:'picked', selector, ariaSnapshot});
      return;
    }
    if (mode === 'assertingVisibility') action = {name:'assertVisible'};
    else if (mode === 'assertingSnapshot') action = {name:'assertSnapshot', ariaSnapshot:dom.ariaSnapshot(model.target, {mode:'codegen'})};
    else if (mode === 'assertingText') return openTextDialog(model, selector);
    else {
      const control = element.closest('select') || element;
      if (checkable(control)) action = {name:'assertChecked', checked:control.checked};
      else if ('value' in control && /^(INPUT|SELECT|TEXTAREA)$/.test(control.nodeName)) action = {name:'assertValue', value:String(control.value)};
      else return;
    }
    setMode('recording');
    clear();
    send({type:'action', action:{...action, selector}});
  }

  function onPointer(event) {
    if (performing || state.mode === 'none' || state.mode === 'standby' || inGlass(event)) return;
    const {type} = event;
    if (type === 'pointerdown') swallow = false;
    if (isPicking()) {
      if (dialog) return;
      consume(event);
      if (type === 'pointerup' || type === 'mouseup') { swallow = true; pick(deep(event)); }
      return;
    }
    if (swallow) return consume(event);
    // The action menu replaces the browser's context menu in the visible recorder.
    if (state.ui && event.button === 2) return consume(event);
    if (type === 'pointerdown' || type === 'mousedown') {
      const element = deep(event);
      if (pressed?.element !== element || type === 'pointerdown') pressed = describe(element);
    }
  }
  function onClick(event) {
    if (performing && event.type !== 'click' && event.type !== 'dblclick' && event.type !== 'contextmenu' || inGlass(event)) return;
    if (event.isTrusted && (swallow || isPicking() && !dialog)) return consume(event);
    if (!isRecording() || !event.isTrusted) return;
    const element = deep(event);
    if (event.type === 'contextmenu') {
      if (state.ui && !performing) { consume(event); openMenu(element, event); return; }
      const model = describe(element);
      if (model) record({name:'click', button:'right', modifiers:modifiers(event), clickCount:1}, model);
      return;
    }
    if (event.type === 'auxclick') {
      if (state.ui && event.button === 2) return consume(event);
      if (event.button !== 1) return;
    } else if (event.type !== 'click') return;
    if (hasOwnEvent(element)) return;
    const model = pressed?.element === element ? pressed : describe(element);
    if (!model) return;
    if (checkable(element)) return record({name:element.checked ? 'check' : 'uncheck'}, model);
    // A label activates its control, which then receives its own click.
    if (checkable(element.closest('label')?.control)) return;
    if (!event.detail) return; // Activated with the keyboard, which is already recorded.
    const action = {name:'click', button:event.button === 1 ? 'middle' : 'left', modifiers:modifiers(event), clickCount:event.detail || 1};
    if (element.nodeName === 'CANVAS') {
      const box = element.getBoundingClientRect();
      action.position = {x:Math.round(event.clientX - box.left), y:Math.round(event.clientY - box.top)};
    }
    record(action, model);
  }
  function onMove(event) {
    if (!isRecording() && !isPicking() || dialog || menu || performing) return;
    if (inGlass(event)) return clear();
    const element = deep(event);
    if (hovered?.element === element && hovered.element.isConnected && overlay._renderedEntries.length) return;
    hovered = describe(element) || undefined;
    show(hovered);
  }
  function onFocus(event) {
    if (!isRecording() || inGlass(event) || !event.target?.nodeType) return;
    const element = deep(event);
    if (element.nodeType !== 1 || element === document.body) return;
    active = describe(element) || undefined;
    if (active) show(active);
  }
  function onInput(event) {
    if (!isRecording() || inGlass(event)) return;
    const element = deep(event);
    if (element.nodeName === 'SELECT') {
      const model = describe(element);
      if (model) record({name:'select', options:[...element.selectedOptions].map(option => option.value)}, model);
    } else if (element.nodeName === 'INPUT' && element.type === 'file') {
      const model = describe(element);
      if (model) record({name:'setInputFiles', files:[...element.files].map(file => file.name)}, model);
    } else if (!checkable(element) && (element.isContentEditable || /^(INPUT|TEXTAREA)$/.test(element.nodeName))) {
      const model = describe(element);
      if (model) record({name:'fill', text:element.isContentEditable ? element.innerText : element.value}, model);
    }
  }
  function isTyping(event, element) {
    const text = element.isContentEditable || element.nodeName === 'TEXTAREA' ||
      (element.nodeName === 'INPUT' && !['button','submit','reset','image','checkbox','radio','file','range','color'].includes(element.type));
    if (['Process','Unidentified','Dead','AltGraph','Shift','Control','Alt','Meta','CapsLock'].includes(event.key)) return true;
    if (checkable(element) && event.key === ' ') return true;
    if (event.key.length === 1) return !(event.ctrlKey || event.metaKey || event.altKey) || event.getModifierState('AltGraph') ||
      (text && 'vx'.includes(event.key.toLowerCase()));
    if (!text) return false;
    return ['Backspace','Delete'].includes(event.key) || (event.key === 'Enter' && element.nodeName !== 'INPUT' && !event.ctrlKey && !event.metaKey);
  }
  function onKey(event) {
    if (!event.isTrusted || inGlass(event)) return;
    if (event.key === 'Escape' && (isPicking() || menu)) {
      consume(event);
      closeMenu();
      closeDialog();
      return setMode('recording');
    }
    if (!isRecording()) return;
    const element = deep(event);
    if (element.nodeType !== 1 || isTyping(event, element)) return;
    const model = describe(element);
    if (!model) return;
    const shift = event.shiftKey && (event.key.length > 1 || event.ctrlKey || event.metaKey || event.altKey);
    const keys = [event.ctrlKey || event.metaKey ? 'ControlOrMeta' : '', event.altKey ? 'Alt' : '', shift ? 'Shift' : '', event.key === ' ' ? 'Space' : event.key];
    record({name:'press', key:keys.filter(Boolean).join('+')}, model);
  }

  const node = (name, className, title, label) => {
    const element = document.createElement(name);
    if (className) element.className = className;
    if (title) element.title = title;
    if (label) element.textContent = label;
    return element;
  };
  function tool(className, title, action) {
    const item = node('x-pw-tool-item', className, title);
    item.append(node('x-div'));
    item.addEventListener('click', action);
    return item;
  }
  // Inline shapes for the class names which the helper's style sheet refers to.
  let icons;
  function installIcons() {
    if (icons) return;
    const svg = name => document.createElementNS('http://www.w3.org/2000/svg', name);
    icons = svg('svg');
    const defs = svg('defs');
    for (const [name, path] of Object.entries({
      gripper:'M5 2h2v2H5zM9 2h2v2H9zM5 7h2v2H5zM9 7h2v2H9zM5 12h2v2H5zM9 12h2v2H9z',
      'circle-large-filled':'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1z',
      'stop-circle':'M3 3h10v10H3z',
      inspect:'M1 1h13v5h-1V2H2v11h4v1H1zM7 7l8 3-3 1.5L10.500 15z',
      'whole-word':'M1 12h14v2H1zM3 10L6 2h1l3 8H9L8 7.500H5L4 10z',
      eye:'M8 3C4 3 1 8 1 8s3 5 7 5 7-5 7-5-3-5-7-5zM8 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4z',
      'symbol-constant':'M1 3h14v10H1zM4 6v1h8V6zM4 9v1h8V9z',
      gist:'M2 1h9l3 3v11H2zM4 6v1h8V6zM4 9v1h8V9z',
      check:'M13.500 3l1 1L6 12.500 1.500 8l1-1L6 10.500z',
      close:'M3 2l5 5 5-5 1 1-5 5 5 5-1 1-5-5-5 5-1-1 5-5-5-5z',
      pass:'M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1zM7 11L4 8l1-1 2 2 4-4 1 1z',
    })) {
      const clip = svg('clipPath');
      clip.id = 'icon-' + name;
      const shape = svg('path');
      shape.setAttribute('d', path);
      clip.append(shape);
      defs.append(clip);
    }
    icons.append(defs);
    overlay.appendChild(icons);
  }
  const buttons = {recording:['record','Record'], inspecting:['pick-locator','Pick locator'], assertingVisibility:['visibility','Assert visibility'],
    assertingText:['text','Assert text'], assertingValue:['value','Assert value'], assertingSnapshot:['snapshot','Assert snapshot']};
  function installToolbar() {
    installIcons();
    toolbar = node('x-pw-overlay');
    const list = node('x-pw-tools-list');
    const gripper = node('x-pw-tool-gripper');
    gripper.append(node('x-div'));
    list.append(gripper);
    for (const [mode, [className, title]] of Object.entries(buttons)) {
      list.append(tool(className, title, () => {
        const next = mode === 'recording' ? (state.mode === 'none' || state.mode === 'standby' ? mode : 'none') : state.mode === mode ? 'recording' : mode;
        if (mode === 'inspecting') state.recordAfterPick = state.mode === 'recording';
        clear();
        setMode(next);
      }));
    }
    toolbar.append(list);
    overlay.appendChild(toolbar);
    Object.assign(toolbar.style, {top:'auto', bottom:'8px', right:'8px'}); // Keep clear of page headers.
  }

  function closeMenu() { menu?.remove(); menu = undefined; }
  function openMenu(element, event) {
    closeMenu();
    const model = describe(element);
    if (!model) return;
    menu = node('x-pw-dialog', 'autosize');
    const list = node('x-pw-action-list');
    list.setAttribute('role', 'list');
    list.setAttribute('aria-label', 'Choose action');
    for (const [kind, label] of [['click','Click'], ['rightClick','Right click'], ['dblclick','Double click'], ['hover','Hover'], ['pick','Pick locator']]) {
      const item = node('x-pw-action-item', '', '', label);
      item.setAttribute('role', 'listitem');
      item.setAttribute('aria-label', label);
      item.addEventListener('click', async () => {
        closeMenu();
        overlay.offGlassPaneClick(outsideMenu);
        clear();
        if (kind === 'pick') {
          state.recordAfterPick = true;
          setMode('inspecting');
          return pick(element);
        }
        // Ask Blood for trusted input. The resulting events are recorded normally.
        if (kind === 'hover') record({name:'hover'}, model);
        performing = true;
        try { await send({type:'perform', kind, selector:qualify(model.selector)}); }
        finally { performing = false; }
      });
      list.append(item);
    }
    menu.append(list);
    place(menu, event.clientX, event.clientY);
    overlay.onGlassPaneClick(outsideMenu);
  }
  function outsideMenu() { closeMenu(); overlay.offGlassPaneClick(outsideMenu); }
  function place(element, x, y) {
    element.addEventListener('click', event => event.stopPropagation());
    overlay.appendChild(element);
    showOverlay();
    const {width, height} = element.getBoundingClientRect();
    element.style.left = Math.max(0, Math.min(x, innerWidth - width)) + 'px';
    element.style.top = Math.max(0, Math.min(y, innerHeight - height)) + 'px';
  }

  function outsideDialog() { closeDialog(); setMode('recording'); }
  function closeDialog() {
    if (!dialog) return;
    dialog.remove();
    dialog = undefined;
    overlay.offGlassPaneClick(outsideDialog);
    clear();
  }
  function openTextDialog(model, selector) {
    installIcons();
    dialog = node('x-pw-dialog');
    const list = node('x-pw-tools-list');
    const body = node('x-pw-dialog-body');
    const area = node('textarea', 'text-editor');
    area.setAttribute('aria-label', 'Expected text');
    area.value = dom.utils.normalizeWhiteSpace(dom.utils.elementText(new Map(), model.target).full);
    list.append(node('label', '', '', 'Assert that element contains text'), node('x-spacer'),
      tool('accept', 'Accept', () => {
        const text = dom.utils.normalizeWhiteSpace(area.value);
        closeDialog();
        setMode('recording');
        if (text) send({type:'action', action:{name:'assertText', selector, text}});
      }),
      tool('cancel', 'Close', outsideDialog));
    body.append(area);
    dialog.append(list, body);
    const box = model.target.getBoundingClientRect();
    place(dialog, box.left, box.bottom + 8);
    overlay.onGlassPaneClick(outsideDialog);
  }

  // Apply a choice immediately. The revision lets it win over older updates in flight.
  function setMode(mode) {
    const revision = (state.revision || 0) + 1;
    broadcast({...state, mode, revision});
    send({type:'mode', mode, revision, recordAfterPick:!!state.recordAfterPick});
  }
  function broadcast(next) {
    (function visit(view) {
      try { view[key]?.setState(next); } catch {}
      for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
    })(window.top);
  }
  let highlighted;
  // Firefox runs init scripts before a child document is active. Popovers fail until then.
  let hiddenOverlay = false;
  function showOverlay() {
    try { overlay.install(); hiddenOverlay = false; }
    catch (error) { if (error.name !== 'InvalidStateError') throw error; hiddenOverlay = true; }
  }
  function setState(next) {
    if ((next.revision || 0) < (state.revision || 0)) return;
    const previous = state;
    state = {...next};
    if (state.testId) options.testId = state.testId;
    if (state.ui && isTop && state.mode !== 'off') { if (!toolbar) installToolbar(); }
    else if (toolbar) { toolbar.remove(); toolbar = undefined; }
    if (toolbar) {
      for (const [mode, [className]] of Object.entries(buttons)) {
        const item = toolbar.querySelector('.' + className);
        item.classList.toggle('toggled', mode === state.mode || (mode === 'recording' && isPicking()));
      }
    }
    if (state.mode !== previous.mode) {
      if (state.mode === 'none' || state.mode === 'standby') { closeMenu(); closeDialog(); clear(); }
      if (state.mode === 'recording' && previous.mode === 'none') previousTree = undefined;
    }
    if (state.highlight !== highlighted) {
      highlighted = state.highlight;
      let list = [];
      try { if (highlighted && isTop) list = [{selector:dom.parseSelector(highlighted)}]; } catch {}
      overlay.setElementHighlights(list);
    }
    if (state.paused) window.__pw_resume = () => send({type:'resume'});
    else delete window.__pw_resume;
    if (isTop && state.actionPoint && typeof state.actionPoint.x === 'number' && typeof state.actionPoint.y === 'number') {
      showOverlay();
      overlay.showActionPoint(state.actionPoint.x, state.actionPoint.y);
    } else {
      overlay.hideActionPoint();
    }
    if (toolbar || highlighted || isRecording() || isPicking() || (isTop && state.actionPoint)) showOverlay();
    else { overlay.uninstall(); hiddenOverlay = false; }
  }

  const listeners = [
    ...['pointerdown','pointerup','mousedown','mouseup'].map(name => [name, onPointer]),
    ...['click','auxclick','dblclick','contextmenu'].map(name => [name, onClick]),
    ['mousemove', onMove], ['pointermove', onMove], ['focus', onFocus], ['input', onInput], ['keydown', onKey],
    ['mouseleave', event => { if (event.target === document && !dialog && !menu) clear(); }],
    ['scroll', () => { if (!highlighted) clear(); }],
    ['fullscreenchange', () => { if (toolbar) showOverlay(); }],
  ];
  function listen() { for (const [name, handler] of listeners) window.addEventListener(name, handler, {capture:true, passive:false}); }
  // document.open() also erases the listeners of our own controls. Rebuild them.
  function restore() {
    listen();
    closeMenu();
    closeDialog();
    toolbar?.remove();
    toolbar = undefined;
    setState(state);
  }
  dom.onGlobalListenersRemoved.add(restore);
  listen();
  // Firefox keeps the window when srcdoc replaces the initial blank document.
  function moved() {
    if (window[key] !== api || api.document === document) return false;
    for (const [name, handler] of listeners) window.removeEventListener(name, handler, true);
    window.removeEventListener('DOMContentLoaded', moved, true);
    dom.onGlobalListenersRemoved.delete(restore);
    installRecorder(InjectedScript, options);
    return true;
  }
  const keepAlive = () => {
    if (window[key] !== api || moved()) return;
    if (hiddenOverlay || !glass.isConnected && (toolbar || highlighted || (isTop && state.actionPoint))) showOverlay();
    builtins.setTimeout(keepAlive, 250);
  };
  let ready = false;
  const api = {document, setState, current:() => ready ? state : undefined, ownerSelector, matches:selector => dom.querySelectorAll(dom.parseSelector(selector), document).filter(element => element.getRootNode() !== overlay._glassPaneShadow).length};
  Object.defineProperty(window, key, {configurable:true, value:api});
  window.addEventListener('DOMContentLoaded', moved, true);
  keepAlive();
  const start = next => {
    ready = true;
    if (next) setState(next);
    testLog('Recorder script ready for test');
  };
  let inherited;
  try { inherited = !isTop && window.parent[key]?.current(); } catch {}
  if (inherited) start(inherited);
  else send({type:'state'}).then(start);
}
