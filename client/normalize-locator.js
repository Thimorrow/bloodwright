import { splitSelector } from './recorder/locators.js';

const enter = 'internal:control=enter-frame';

// Playwright's resolveSelector uses context strictness for each frame owner
// and the final match. The driver always resolves strictly.
function firstMatches(selector) {
  if (/^aria-ref=(?:f\d+)?e\d+$/.test(selector)) return selector;
  const parts = splitSelector(selector);
  return parts.flatMap(part => part === enter ? ['nth=0', part] : [part]).concat('nth=0').join(' >> ');
}

export async function normalizeLocator(locator) {
  const {_page:page, _frame:frame, _target:target} = locator;
  if (frame._parent && frame.isDetached()) throw Error('Frame was detached');
  const query = page.context()._strictSelectors ? target : firstMatches(target);
  const {resolvedSelector, locatorCode} = await page._resolveSelector(query, 'javascript');
  if (!frame._parent) return frame._query(resolvedSelector, locatorCode);

  // The driver names every owner from the page root. Frame._query already
  // supplies the path to this frame. Keep the full code for toString().
  const parts = splitSelector(resolvedSelector);
  let start = 0;
  for (let current = frame; current._parent; current = current._parent) {
    const owner = parts.indexOf(enter, start);
    if (owner < 0) throw Error('Unable to generate locator for ' + target);
    start = owner + 1;
  }
  return frame._query(parts.slice(start).join(' >> '), locatorCode);
}
