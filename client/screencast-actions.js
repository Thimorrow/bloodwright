// page.screencast.showActions()/hideActions(): title, cursor and optional
// highlight and point for each action, as in Playwright 1.66.1.
import { setTimeout as sleep } from 'node:timers/promises';

const POSITIONS = ['top-left', 'top', 'top-right', 'bottom-left', 'bottom', 'bottom-right'];
// Method, title and whether it acts with the pointer.
const ACTIONS = {
  click:['Click', true], hover:['Hover', true], tap:['Tap', true], check:['Check', true], uncheck:['Uncheck', true],
  fill:['Fill'], type:['Type'], press:['Press'], selectOption:['Select option'], setInputFiles:['Set input files'],
};
const TRIAL = new Set(['click', 'hover', 'check', 'uncheck']);

// Runs in the utility world. All state lives in the DOM, and values only
// arrive as JSON data. Inline styles keep it independent of the page's CSP.
function render({token, clear, title, position, titleStyle, pointStyle, highlightStyle, box, point, cursor}) {
  const NAME = 'x-pw-screencast';
  let host = document.querySelector(NAME);
  if (!host) {
    if (clear !== undefined || !document.documentElement) return;
    host = document.createElement(NAME);
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647';
    host.attachShadow({mode:'open'});
    document.documentElement.appendChild(host);
  }
  const root = host.shadowRoot;
  const find = name => root.querySelector(name);
  const add = (name, css) => {
    find(name)?.remove();
    const element = document.createElement(name);
    element.style.cssText = css;
    return root.appendChild(element);
  };
  const remove = (...names) => { for (const name of names) find(name)?.remove(); };
  if (clear !== undefined) {
    // A later action owns the decorations by now.
    if (host.dataset.token === String(clear))
      remove('x-pw-title', 'x-pw-screencast-point', 'x-pw-screencast-highlight');
    return;
  }
  if (token !== undefined) host.dataset.token = String(token);
  if (title !== undefined) {
    remove('x-pw-screencast-point', 'x-pw-screencast-highlight');
    const element = add('x-pw-title', 'position:absolute;color:white;background-color:rgba(0,0,0,.8);border-radius:6px;' +
      'padding:6px;font:14px sans-serif;white-space:nowrap;' + (titleStyle ?? ''));
    element.textContent = title;
    for (const side of ['top', 'right', 'bottom', 'left']) element.style.removeProperty(side);
    const [vertical, horizontal] = position.split('-');
    element.style[vertical] = '6px';
    if (horizontal) element.style[horizontal] = '6px';
    else {
      element.style.left = '50%';
      element.style.transform = 'translateX(-50%)';
    }
    const place = (name, css, {x, y, width, height}) => Object.assign(add(name, 'position:absolute;box-sizing:border-box;' + css).style,
      {left:x + 'px', top:y + 'px', width:width === undefined ? undefined : width + 'px', height:height === undefined ? undefined : height + 'px'});
    if (highlightStyle && box) place('x-pw-screencast-highlight', highlightStyle + ';', box);
    if (pointStyle && point) place('x-pw-screencast-point', pointStyle + ';transform:translate(-50%,-50%)', point);
  }
  if (cursor) {
    const element = find('x-pw-action-cursor') ?? add('x-pw-action-cursor',
      'position:absolute;width:14px;height:20px;background:black;outline:1px solid white;' +
      'clip-path:polygon(0 0,100% 70%,55% 70%,35% 100%,0 85%);transition:left .3s,top .3s');
    element.style.left = Math.round(cursor.x) + 'px';
    element.style.top = Math.round(cursor.y) + 'px';
  }
}

const hideCursor = () => document.querySelector('x-pw-screencast')?.shadowRoot.querySelector('x-pw-action-cursor')?.remove();

function checked({duration = 500, position = 'top-right', fontSize, cursor = 'pointer', style = {}} = {}) {
  if (!Number.isFinite(duration) || duration < 0) throw TypeError('duration: expected a non-negative number');
  if (!POSITIONS.includes(position)) throw TypeError('position: expected one of ' + POSITIONS.join(', '));
  if (cursor !== 'none' && cursor !== 'pointer') throw TypeError('cursor: expected one of none, pointer');
  if (fontSize !== undefined && !Number.isFinite(fontSize)) throw TypeError('fontSize: expected a number');
  return {duration, position, cursor, pointStyle:style.point, highlightStyle:style.highlight,
    titleStyle:(fontSize === undefined ? '' : 'font-size:' + fontSize + 'px;') + (style.title ?? '')};
}

export function installScreencastActions(page) {
  let settings, point, token = 0, listening = false;
  const run = (fn, arg) => page._utilityEvaluate(page.mainFrame(), '(' + fn + ')(' + (JSON.stringify(arg) ?? '') + ')');
  // Decorations are best effort. A navigation or a closed page must not fail the action.
  const draw = (fn, arg) => run(fn, arg).catch(() => {});
  const restore = frame => { if (frame === page.mainFrame() && point) draw(render, {cursor:point}); };

  async function hideActions() {
    settings = point = undefined;
    if (listening) page.off('framenavigated', restore);
    listening = false;
    if (!page.isClosed()) await draw(hideCursor);
  }

  async function showActions(options) {
    settings = checked(options);
    if (settings.cursor === 'none') {
      point = undefined;
      await draw(hideCursor);
    }
    if (!listening) page.on('framenavigated', restore);
    listening = true;
    return {dispose:hideActions, [Symbol.asyncDispose]:hideActions};
  }

  page.screencast = Object.assign(page.screencast ?? {}, {showActions, hideActions});

  async function annotate(name, target, options, title, pointer) {
    const current = settings;
    const box = await target.boundingBox({timeout:options.timeout});
    if (!box) return;
    const at = options.position ? {x:box.x + options.position.x, y:box.y + options.position.y} :
      {x:box.x + box.width / 2, y:box.y + box.height / 2};
    if (pointer && current.cursor !== 'none') {
      // Appear at the previous point first, so that the move is visible.
      if (point) await draw(render, {cursor:point});
      point = at;
    }
    const id = ++token;
    await draw(render, {...current, token:id, title:name === 'click' && options.clickCount === 2 ? 'Double click' : title,
      box, point:pointer ? at : undefined, cursor:pointer && current.cursor !== 'none' ? at : undefined});
    await sleep(current.duration);
    await draw(render, {clear:id});
  }

  for (const [name, [title, pointer]] of Object.entries(ACTIONS)) {
    const action = page[name];
    // Position of the options argument after the selector.
    const index = ['fill', 'type', 'press', 'selectOption', 'setInputFiles'].includes(name) ? 1 : 0;
    Object.defineProperty(page, name, {configurable:true, writable:true, value:function(selector, ...args) {
      if (!settings) return action.call(this, selector, ...args);
      return (async () => {
        let options = args[index] ?? {};
        // Only click() takes a frame, after its options.
        const frame = name === 'click' ? args[1] : undefined;
        const timeout = options.timeout ?? this._timeout ?? this._context._timeout ?? 30000;
        const end = performance.now() + timeout;
        const remaining = () => timeout ? {...options, timeout:Math.max(1, Math.ceil(end - performance.now()))} : options;
        if (!options.trial) {
          try {
            // Wait until the pointer can act before showing where it will.
            if (TRIAL.has(name) && !options.force) await action.call(this, selector, ...args.slice(0, index), {...options, trial:true}, ...args.slice(index + 1));
            await annotate(name, (frame ?? this).locator(selector).first(), remaining(), title, pointer);
          } catch {
            // The action itself reports what is wrong with its target.
          }
        }
        const rest = [...args];
        if (timeout) rest[index] = remaining();
        return action.call(this, selector, ...rest);
      })();
    }});
  }
}
