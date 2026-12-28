// The reference protocol reserves these top-level namespaces independently
// of the platform. Project the live client and driver registries separately.
// Never retain a handle solely for inspection.
const ids = new WeakMap();
let next = 0;
function node(kind, object, objects = []) {
  if (!ids.has(object)) ids.set(object, ++next);
  return {_guid:kind + '@' + ids.get(object), objects};
}

function pageState(page) {
  const objects = page.frames().map(frame => node('frame', frame));
  const request = page._documentRequest;
  if (request) {
    const response = request.existingResponse();
    objects.push(node('request', request, response ? [node('response', response)] : []));
  }
  for (const binding of page._debugBindings.values())
    objects.push(node('disposable', binding));
  return node('page', page, objects);
}

function contextState(context, driver) {
  const pages = driver ? [...driver.pages.values()].filter(p => p.context() === context) : context.pages();
  const objects = pages.map(pageState);
  if (context.debugger) objects.push(node('debugger', context.debugger));
  if (context.request) objects.push(node('request-context', context.request,
    context.request.tracing ? [node('tracing', context.request.tracing)] : []));
  if (context.tracing) objects.push(node('tracing', context.tracing));
  return node('browser-context', context, objects);
}

function browserState(browser, remote) {
  const driver = browser._driver;
  const contexts = remote ? [...driver.contexts.values()] : browser.contexts();
  const objects = contexts.map(context => contextState(context, remote && driver));
  for (const session of driver.sessions.values())
    if (!session._page) objects.push(node('cdp-session', session));
  return node('browser', browser, objects);
}

export function scopeRoot(types, browsers, remote) {
  return {_debugScopeState() {
    const objects = ['Playwright', 'localUtils', 'android', 'electron'].map(_guid => ({_guid, objects:[]}));
    const registered = new Set([...types, ...[...browsers].map(browser => browser.browserType())]);
    for (const type of registered) {
      const owned = [...browsers].filter(browser => browser.browserType() === type);
      objects.push(node('browser-type', type, owned.map(browser => browserState(browser, remote))));
    }
    return {_guid:'', objects};
  }};
}
