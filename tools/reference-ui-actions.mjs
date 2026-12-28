// Shared by UI mode and the trace-only document. Keep this function self-contained
// because it is serialized into the viewer.
export function createActionView(make, actions, copyButton) {
  const call = make('section', { class: 'call-tab', role: 'tabpanel', 'aria-label': 'Call' });
  const log = make('section', { role: 'listbox', 'aria-label': 'Log entries' });
  const byId = new Map(actions.map(action => [action.callId, action]));
  const origin = actions[0]?.startTime ?? 0;
  function category(action) {
    if (!action || action.error) return;
    if (action.className === 'Route' || /^(route|unroute|routeFromHAR|unrouteAll|setNetworkInterceptionPatterns)$/.test(action.method)) return 'network';
    if (/^(getAttribute|innerHTML|innerText|textContent|inputValue|isChecked|isDisabled|isEditable|isEnabled|isHidden|isVisible|count|queryCount|title|content|boundingBox|allTextContents|allInnerTexts)$/.test(action.method)) return 'getters';
    if (/^(setDefaultTimeout|setDefaultNavigationTimeout|setExtraHTTPHeaders|setGeolocation|setOffline|setHTTPCredentials|grantPermissions|clearPermissions|addInitScript)$/.test(action.method)) return 'config';
  }
  function steps() {
    const roots = [];
    const parents = new Map();
    const names = { goto: 'Navigate', evaluateExpression: 'Evaluate', newPage: 'Create page',
      close: 'Close page', dblclick: 'Double click', keyboardPress: 'Press', keyboardDown: 'Key down',
      keyboardUp: 'Key up', keyboardType: 'Type', keyboardInsertText: 'Insert',
      route: 'Route requests', setNetworkInterceptionPatterns: 'Route requests', fulfill: 'Fulfill request', continue: 'Continue request', abort: 'Abort request' };
    for (const action of actions) {
      const method = String(action.method || '');
      const label = method.replace(/[A-Z]/g, c => ' ' + c.toLowerCase());
      let title = action.title || (Object.hasOwn(names, method) && names[method]) || label.charAt(0).toUpperCase() + label.slice(1);
      title = String(title).replace(/\s*\{url\}/g, '');
      const subject = { press: 'key', getAttribute: 'name', keyboardPress: 'key', keyboardDown: 'key',
        keyboardUp: 'key', keyboardType: 'text', keyboardInsertText: 'text', waitForEvent: 'event' }[method];
      if (!action.title && subject && action.params?.[subject] !== undefined)
        title += ' ' + JSON.stringify(action.params[subject]);
      const step = { title, callId: action.callId, steps: [],
        duration: action.endTime == null ? undefined : Math.max(0, Math.round(action.endTime - action.startTime)) };
      (parents.get(action.parentId)?.steps ?? roots).push(step);
      parents.set(action.callId, step);
    }
    return roots;
  }
  // Evaluation arguments use the protocol's tagged value encoding. Keep raw
  // Blood results intact and display handles/references without dereferencing.
  function decode(value, depth = 0) {
    if (!value || typeof value !== 'object') return value;
    if (depth > 100) return '…';
    if (Object.hasOwn(value, 'h')) return '<handle>';
    if (Object.hasOwn(value, 'ref')) return '<ref ' + value.ref + '>';
    if (value.v === 'null') return null;
    if (value.v === 'undefined') return undefined;
    if (typeof value.v === 'string') return value.v;
    if (Array.isArray(value.a)) return value.a.map(item => decode(item, depth + 1));
    if (Array.isArray(value.o)) return Object.fromEntries(value.o.map(pair => [pair?.k, decode(pair?.v, depth + 1)]));
    return value.n ?? value.b ?? value.s ?? value.d ?? value;
  }
  function show(action, title) {
    call.replaceChildren();
    log.replaceChildren();
    if (!action) { call.textContent = 'No recorded call'; return; }
    const line = (...children) => call.append(make('div', { class: 'call-line' }, ...children));
    line(title);
    line('start:' + Math.round(action.startTime - origin) + 'ms');
    if (action.endTime != null) line('duration:' + Math.round(action.endTime - action.startTime) + 'ms');
    function field(name, value) {
      const evaluation = /eval|waitForFunction/i.test(action.method);
      if (evaluation && name === 'value') value = decode(value);
      if (((evaluation && name === 'arg') || name === 'eventInit' || name === 'expectedValue') &&
          value && typeof value.value === 'object') value = decode(value.value);
      const locator = name === 'selector' && action.suffix;
      const text = locator ? action.suffix.trim() : JSON.stringify(value) ?? 'undefined';
      const display = text.replace(/\\n/g, '↵');
      line((locator ? 'locator' : name) + ':', make('span', { class: 'call-value' },
        display.length > 1000 ? display.slice(0, 1000) + '…' : display), copyButton(text));
    }
    for (const [key, value] of Object.entries(action.params ?? {})) field(key, value);
    if (Object.hasOwn(action, 'result')) {
      if (action.result && typeof action.result === 'object' && !Array.isArray(action.result)) {
        for (const [key, value] of Object.entries(action.result)) field(key, value);
      } else field('value', action.result);
    }
    if (action.error) field('error', action.error.message ?? action.error);
    for (const entry of action.log ?? []) {
      const elapsed = Math.round((entry.time ?? action.startTime) - action.startTime);
      log.append(make('div', { role: 'option', style: 'white-space:pre-wrap' }, elapsed + 'ms', entry.message));
    }
  }
  return { byId, call, log, steps, category, show };
}
