// Browser tools for a paused test. They act on the test's own contexts with the
// Blood client, inside the test worker.
import { stripVTControlCharacters } from 'node:util';

const quote = value => "'" + String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  .replace(/\n/g, '\\n').replace(/\r/g, '\\r') + "'";
const block = (language, text) => '```' + language + '\n' + text + '\n```';
const MAX_ENTRIES = 500;

function push(list, value) {
  if (list.length === MAX_ENTRIES) list.shift();
  list.push(value);
}

export function browserSession() {
  const contexts = [];
  const logs = new WeakMap();
  let current, dialog, dialogSeen;

  const log = page => {
    let entry = logs.get(page);
    if (!entry) logs.set(page, entry = {console:[], network:[]});
    return entry;
  };

  function watch(context) {
    contexts.push(context);
    context.on('console', message => {
      const page = message.page();
      const {url = '', lineNumber = 0} = message.location();
      if (page) push(log(page).console, {type:message.type(), text:`[${message.type().toUpperCase()}] ${message.text()} @ ${url}:${lineNumber + 1}`});
    });
    context.on('weberror', error => {
      const value = error.error();
      push(log(error.page()).console, {type:'error', text:String(value.stack || value.message)});
    });
    const record = (request, status) => {
      let page;
      try { page = request.frame().page(); } catch { return; }
      push(log(page).network, `[${request.method()}] ${request.url()} => ${status}`);
    };
    context.on('response', response => record(response.request(), `[${response.status()}] ${response.statusText()}`.trim()));
    context.on('requestfailed', request => record(request, '[FAILED] ' + (request.failure()?.errorText ?? '')));
  }

  const pages = () => contexts.flatMap(context => context.isClosed?.() ? [] : context.pages()).filter(page => !page.isClosed());

  function page() {
    const open = pages();
    if (!open.includes(current)) current = open.at(-1);
    if (!current) throw Error('No open page in the paused test');
    return current;
  }

  function attachDialogs(target) {
    if (target._testMcpDialogs) return;
    target._testMcpDialogs = true;
    target.on('dialog', value => { dialog = value; dialogSeen?.(); });
  }

  const snapshot = target => target.ariaSnapshot({mode:'ai'});

  async function pausedMessage(info) {
    const lines = [];
    if (info.errors.length) {
      lines.push('### Paused on error:');
      for (const error of info.errors) {
        const message = stripVTControlCharacters(String(error?.message ?? error));
        lines.push(/^\w*Error: /.test(message) ? message : (error?.name ?? 'Error') + ': ' + message);
      }
    } else lines.push('### Paused at end of test. ready for interaction');
    const open = pages();
    if (!open.length) {
      lines.push('', 'Only tests that use default Playwright context or page fixture support test_debug');
      return lines.join('\n');
    }
    for (let i = 0; i < open.length; i++) {
      const target = open[i];
      attachDialogs(target);
      lines.push('', `### Page ${open.length > 1 ? (i + 1) + ' of ' + open.length : 'state'}`,
        `- Page URL: ${target.url()}`, `- Page Title: ${await target.title()}`.trim());
      const errors = info.errors.length ? log(target).console.filter(entry => entry.type === 'error') : [];
      if (errors.length) lines.push('- Console Messages:', ...errors.map(entry => '  - ' + entry.text));
      lines.push('- Page Snapshot:', '```yaml', await snapshot(target), '```');
    }
    lines.push('');
    if (info.errors.length) lines.push('### Task', 'Try recovering from the error prior to continuing');
    return lines.join('\n');
  }

  async function locate(target) {
    if (typeof target !== 'string' || !target) throw Error('A target reference or selector is required');
    if (!/^(?:f\d+)?e\d+$/.test(target)) {
      const locator = page().locator(target);
      return {locator, code:`locator(${quote(target)})`};
    }
    const selector = 'aria-ref=' + target;
    const {locatorCode} = await page()._resolveSelector(selector, 'javascript');
    return {locator:page().locator(selector), code:locatorCode};
  }

  // An action may open a modal dialog and then never settle until it is handled.
  async function action(run) {
    for (const target of pages()) attachDialogs(target);
    const opened = new Promise(resolve => { dialogSeen = resolve; });
    const work = run();
    work.catch(() => {});
    try { await Promise.race([work, opened]); }
    finally { dialogSeen = undefined; }
  }

  async function verify(check, message) {
    const deadline = Date.now() + 5000;
    while (!await check()) {
      if (Date.now() > deadline) throw Error(message);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }

  const tools = {
    async browser_snapshot({target}) {
      const text = target ? await (await locate(target)).locator.ariaSnapshot({mode:'ai'}) : await snapshot(page());
      return {inline:text};
    },
    async browser_navigate({url}) {
      const parsed = new URL(url);
      if (!['http:', 'https:', 'about:', 'data:'].includes(parsed.protocol)) throw Error('Unsupported URL protocol');
      await action(() => page().goto(url));
      return {code:`await page.goto(${quote(url)});`, snapshot:true};
    },
    async browser_navigate_back() {
      await action(() => page().goBack());
      return {code:'await page.goBack();', snapshot:true};
    },
    async browser_click({target, doubleClick, button, modifiers}) {
      const {locator, code} = await locate(target);
      const options = {...(button && {button}), ...(modifiers && {modifiers})};
      const method = doubleClick ? 'dblclick' : 'click';
      await action(() => locator[method](options));
      return {code:`await page.${code}.${method}(${Object.keys(options).length ? JSON.stringify(options) : ''});`, snapshot:true};
    },
    async browser_hover({target}) {
      const {locator, code} = await locate(target);
      await action(() => locator.hover());
      return {code:`await page.${code}.hover();`, snapshot:true};
    },
    async browser_type({target, text, submit, slowly}) {
      const {locator, code} = await locate(target);
      const method = slowly ? 'pressSequentially' : 'fill';
      await action(async () => {
        await locator[method](text);
        if (submit) await locator.press('Enter');
      });
      const lines = [`await page.${code}.${method}(${quote(text)});`];
      if (submit) lines.push(`await page.${code}.press('Enter');`);
      return {code:lines.join('\n'), snapshot:true};
    },
    async browser_press_sequentially({text, submit}) {
      await action(async () => {
        await page().keyboard.type(text);
        if (submit) await page().keyboard.press('Enter');
      });
      return {code:`await page.keyboard.type(${quote(text)});` + (submit ? "\nawait page.keyboard.press('Enter');" : ''), snapshot:true};
    },
    async browser_press_key({key}) {
      await action(() => page().keyboard.press(key));
      return {code:`await page.keyboard.press(${quote(key)});`, snapshot:true};
    },
    async browser_select_option({target, values}) {
      const {locator, code} = await locate(target);
      await action(() => locator.selectOption(values));
      return {code:`await page.${code}.selectOption(${JSON.stringify(values)});`, snapshot:true};
    },
    async browser_drag({startTarget, endTarget}) {
      const start = await locate(startTarget), end = await locate(endTarget);
      await action(() => start.locator.dragTo(end.locator));
      return {code:`await page.${start.code}.dragTo(page.${end.code});`, snapshot:true};
    },
    async browser_fill_form({fields}) {
      const lines = [];
      for (const {target, type, value} of fields) {
        const {locator, code} = await locate(target);
        const [method, argument] = type === 'checkbox' || type === 'radio' ? ['setChecked', String(value) === 'true'] :
          type === 'combobox' ? ['selectOption', {label:value}] : ['fill', String(value)];
        await action(() => locator[method](argument));
        lines.push(`await page.${code}.${method}(${JSON.stringify(argument)});`);
      }
      return {code:lines.join('\n'), snapshot:true};
    },
    async browser_file_upload({target, paths = []}) {
      const {locator, code} = await locate(target);
      await action(() => locator.setInputFiles(paths));
      return {code:`await page.${code}.setInputFiles(${JSON.stringify(paths)});`, snapshot:true};
    },
    async browser_handle_dialog({accept, promptText}) {
      if (!dialog) throw Error('No dialog is currently open');
      const value = dialog;
      dialog = undefined;
      await (accept ? value.accept(promptText) : value.dismiss());
      return {result:accept ? 'Dialog accepted' : 'Dialog dismissed', snapshot:true};
    },
    async browser_evaluate({function:source, target}) {
      // The source is only ever compiled by the browser, never by this process.
      const fn = String(source);
      const text = fn.includes('=>') || /^\s*(async\s+)?function\b/.test(fn) ? fn : `() => (${fn})`;
      let value, code;
      if (target) {
        const found = await locate(target);
        value = await found.locator.evaluate((element, body) => (0, eval)('(' + body + ')')(element), text);
        code = `await page.${found.code}.evaluate(${quote(text)});`;
      } else {
        value = await page().mainFrame().evaluateExpression(undefined, text, {isFunction:true});
        code = `await page.evaluate(${quote(text)});`;
      }
      return {result:JSON.stringify(value, null, 2) ?? 'undefined', code};
    },
    async browser_generate_locator({target}) {
      return {result:(await locate(target)).code};
    },
    async browser_console_messages({level}) {
      const order = ['error', 'warning', 'info', 'debug'];
      const limit = order.indexOf(level ?? 'debug');
      const rank = type => type === 'error' || type === 'assert' ? 0 : type === 'warning' ? 1 : type === 'debug' ? 3 : 2;
      await page().title();
      return {result:log(page()).console.filter(entry => rank(entry.type) <= limit).map(entry => entry.text).join('\n')};
    },
    async browser_network_requests() {
      await page().title();
      return {result:log(page()).network.map((line, i) => `${i + 1}. ${line}`).join('\n')};
    },
    async browser_resize({width, height}) {
      await page().setViewportSize({width, height});
      return {code:`await page.setViewportSize({ width: ${Number(width)}, height: ${Number(height)} });`};
    },
    async browser_close() {
      await page().close();
      return {code:'await page.close();'};
    },
    async browser_tabs({action:kind, index}) {
      let open = pages();
      if (kind === 'new') current = await page().context().newPage();
      else if (kind === 'select') current = open[index] ?? (() => { throw Error('Invalid tab index'); })();
      else if (kind === 'close') await (open[index] ?? page()).close();
      else if (kind !== 'list') throw Error('Unsupported tab action');
      open = pages();
      const active = open.length ? page() : undefined;
      const lines = [];
      for (const [i, tab] of open.entries())
        lines.push(`- ${i}: ${tab === active ? '(current) ' : ''}[${await tab.title()}](${tab.url()})`);
      return {result:lines.join('\n')};
    },
    async browser_wait_for({time, text, textGone}) {
      if (time !== undefined) await new Promise(resolve => setTimeout(resolve, Math.min(Number(time), 30) * 1000));
      if (textGone) await page().getByText(textGone).first().waitFor({state:'hidden', timeout:5000});
      if (text) await page().getByText(text).first().waitFor({state:'visible', timeout:5000});
      return {result:'Done waiting', snapshot:true};
    },
    async browser_mouse_move_xy({x, y}) {
      await page().mouse.move(x, y);
      return {code:`await page.mouse.move(${Number(x)}, ${Number(y)});`};
    },
    async browser_mouse_click_xy({x, y}) {
      await action(() => page().mouse.click(x, y));
      return {code:`await page.mouse.click(${Number(x)}, ${Number(y)});`, snapshot:true};
    },
    async browser_mouse_drag_xy({startX, startY, endX, endY}) {
      const mouse = page().mouse;
      await action(async () => {
        await mouse.move(startX, startY); await mouse.down(); await mouse.move(endX, endY); await mouse.up();
      });
      return {code:[`await page.mouse.move(${Number(startX)}, ${Number(startY)});`, 'await page.mouse.down();',
        `await page.mouse.move(${Number(endX)}, ${Number(endY)});`, 'await page.mouse.up();'].join('\n'), snapshot:true};
    },
    async browser_take_screenshot() {
      const data = await page().screenshot();
      return {image:data.toString('base64'), code:'await page.screenshot();'};
    },
    async browser_verify_element_visible({role, accessibleName}) {
      const locator = page().getByRole(role, {name:accessibleName});
      await verify(() => locator.isVisible(), 'Element not found');
      return {result:'Done', code:`await expect(page.getByRole(${quote(role)}, { name: ${quote(accessibleName)} })).toBeVisible();`};
    },
    async browser_verify_text_visible({text}) {
      const locator = page().getByText(text).filter({visible:true}).first();
      await verify(() => locator.isVisible(), 'Text not found');
      return {result:'Done', code:`await expect(page.getByText(${quote(text)})).toBeVisible();`};
    },
    async browser_verify_list_visible({target, items}) {
      const {locator, code} = await locate(target);
      await verify(async () => {
        const text = await locator.innerText();
        return items.every(item => text.includes(item));
      }, 'List items not found');
      return {result:'Done', code:items.map(item => `await expect(page.${code}).toContainText(${quote(item)});`).join('\n')};
    },
    async browser_verify_value({type, target, value}) {
      const {locator, code} = await locate(target);
      const checkbox = type === 'checkbox' || type === 'radio';
      await verify(async () => String(checkbox ? await locator.isChecked() : await locator.inputValue()) === String(value), 'Value does not match');
      const assertion = checkbox ? (String(value) === 'true' ? 'toBeChecked()' : 'not.toBeChecked()') : `toHaveValue(${quote(value)})`;
      return {result:'Done', code:`await expect(page.${code}).${assertion};`};
    },
  };

  async function call(name, args) {
    try {
      if (!Object.hasOwn(tools, name)) throw Error('Unsupported tool: ' + name);
      if (dialog && name !== 'browser_handle_dialog') return {modal:`- ["${dialog.type()}" dialog with message "${dialog.message()}"]: can be handled by browser_handle_dialog`};
      const reply = await tools[name](args);
      const sections = [];
      if (reply.result !== undefined) sections.push(['Result', reply.result]);
      if (reply.code) sections.push(['Ran Playwright code', block('js', reply.code)]);
      if (dialog) sections.push(['Modal state', `- ["${dialog.type()}" dialog with message "${dialog.message()}"]: can be handled by browser_handle_dialog`]);
      else if (pages().length && (reply.snapshot || reply.inline !== undefined)) {
        const target = page();
        sections.push(['Page', `- Page URL: ${target.url()}\n- Page Title: ${await target.title()}`.trim()]);
      }
      return {sections, inline:reply.inline, snapshot:reply.snapshot && !dialog && pages().length ? await snapshot(page()) : undefined,
        image:reply.image};
    } catch (error) {
      return {error:stripVTControlCharacters(String(error?.message ?? error))};
    }
  }

  return {watch, pausedMessage, call};
}
