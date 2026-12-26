import { randomUUID } from 'node:crypto';

// Runs in the utility world of the main frame, so the page's own globals are
// neither read nor changed. Every call carries the complete state. A repeated
// or late call after a navigation therefore cannot add an overlay twice.
function render({overlays, visible, open}) {
  const key = '__blood_overlays__';
  let state = globalThis[key];
  if (!state && !overlays.length) return true;
  const create = name => document.createElementNS('http://www.w3.org/1999/xhtml', name);
  // Set styles through the CSSOM, which a page's style-src policy permits.
  const style = (element, values) => {
    for (const [name, value] of Object.entries(values)) element.style.setProperty(name, value, 'important');
  };
  if (!state) {
    const glass = create('x-pw-glass');
    glass.setAttribute('popover', 'manual');
    style(glass, {position:'fixed', inset:'0', width:'100%', height:'100%', 'max-width':'none', 'max-height':'none',
      margin:'0', padding:'0', border:'none', overflow:'visible', 'pointer-events':'none', display:'flex',
      background:'transparent', color:'#333', 'color-scheme':'light', direction:'ltr',
      font:'13px system-ui, Ubuntu, "Droid Sans", sans-serif'});
    const container = create('x-pw-user-overlays');
    style(container, {position:'absolute', inset:'0'});
    glass.attachShadow({mode:open ? 'open' : 'closed'}).append(container);
    state = {glass, container, elements:new Map(), timer:undefined, observer:undefined};
    Object.defineProperty(globalThis, key, {configurable:true, value:state});
    // Dialogs and popovers opened later paint above the glass. document.open()
    // can also remove it. Put it back on top while there is something to show.
    state.raise = () => {
      const root = document.documentElement;
      if (!root) return false;
      if (glass.parentNode !== root || glass.nextElementSibling) root.append(glass);
      try { glass.hidePopover(); glass.showPopover(); } catch {}
      return true;
    };
    state.tick = () => {
      state.raise();
      state.timer = setTimeout(state.tick, 500);
    };
  }
  const {glass, container, elements} = state;
  const wanted = new Set(overlays.map(([id]) => id));
  for (const [id, element] of elements) {
    if (wanted.has(id)) continue;
    element.remove();
    elements.delete(id);
  }
  for (const [id, html] of overlays) {
    if (elements.has(id)) continue;
    // Template content is inert. Nothing loads or runs before the cleanup.
    const template = create('template');
    template.innerHTML = html;
    for (const script of template.content.querySelectorAll('script')) script.remove();
    for (const node of template.content.querySelectorAll('*')) {
      for (const {name} of [...node.attributes])
        if (/^on/i.test(name)) node.removeAttribute(name);
    }
    const element = create('div');
    element.className = 'x-pw-user-overlay';
    style(element, {position:'absolute', inset:'0'});
    element.append(template.content);
    elements.set(id, element);
    container.append(element);
  }
  style(container, {display:visible && elements.size ? 'block' : 'none'});
  clearTimeout(state.timer);
  state.observer?.disconnect();
  state.timer = state.observer = undefined;
  if (!elements.size) {
    glass.remove();
    return true;
  }
  if (!state.raise()) {
    // The document has committed, but its parser has not created <html> yet.
    state.observer = new MutationObserver(() => { if (state.raise()) state.observer.disconnect(); });
    state.observer.observe(document, {childList:true});
  }
  state.timer = setTimeout(state.tick, 500);
  return true;
}

const contextLost = error =>
  /context was destroyed|cannot find (?:execution )?context|execution context|target navigated|Frame was detached/i.test(error?.message);

export class Screencast {
  #page;
  #overlays = new Map();
  #hidden = false;
  #suspended = 0;

  constructor(page) { this.#page = page; }

  // The state is read when the command is queued, so the last one sent wins.
  async #render() {
    const page = this.#page;
    for (let attempt = 0;; attempt++) {
      const state = {overlays:[...this.#overlays], visible:!this.#hidden && !this.#suspended,
        open:process.env.BLOOD_UPSTREAM_REFERENCE === '1'};
      try { return await page._utilityEvaluate(page.mainFrame(), '(' + render + ')(' + JSON.stringify(state) + ')'); }
      catch (error) {
        // The replacement document gets the overlays from _restore().
        if (!contextLost(error) || page._closing || page.isClosed()) throw error;
        if (attempt === 3) return;
      }
    }
  }

  // A new document starts empty. Never block event handling on the browser.
  _restore() {
    if (!this.#overlays.size) return;
    this.#page._driver.outsideRoute(() => this.#render()).catch(() => {});
  }

  async #remove(id) {
    if (!this.#overlays.delete(id) || this.#page._closing || this.#page.isClosed()) return;
    try { await this.#render(); }
    catch (error) { if (!this.#page._closing && !this.#page.isClosed()) throw error; }
  }

  async showOverlay(html, options = {}) {
    if (typeof html !== 'string') throw TypeError('screencast.showOverlay: expected html to be a string');
    const {duration} = options ?? {};
    if (duration !== undefined && (!Number.isFinite(duration) || duration < 0))
      throw TypeError('screencast.showOverlay: expected duration to be a non-negative finite number');
    const id = randomUUID();
    this.#overlays.set(id, html);
    try { await this.#render(); }
    catch (error) { this.#overlays.delete(id); throw error; }
    const dispose = () => this.#remove(id);
    if (duration) {
      await new Promise(resolve => setTimeout(resolve, duration));
      await dispose();
    }
    return {dispose, [Symbol.asyncDispose]:dispose};
  }

  async #setHidden(hidden) {
    // As in Playwright, this only affects a page that has overlays.
    if (!this.#overlays.size) return;
    this.#hidden = hidden;
    await this.#render();
  }
  showOverlays() { return this.#setHidden(false); }
  hideOverlays() { return this.#setHidden(true); }

  // Image assertions leave overlays out, including ones added meanwhile.
  // Afterwards overlays that the test had hidden itself remain hidden.
  async _withoutOverlays(callback) {
    this.#suspended++;
    try {
      if (this.#overlays.size) await this.#render();
      return await callback();
    } finally {
      this.#suspended--;
      // A page closed during the capture must not replace the original error.
      if (this.#overlays.size) await this.#render().catch(() => {});
    }
  }
}
