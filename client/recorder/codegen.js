// Render recorded actions as source code. No page text reaches the output unquoted.
import { describeLocator, formatLocator, quoteJS } from './locators.js';
import { devices } from '../third_party/device-descriptors.js';

const title = s => s[0].toUpperCase() + s.slice(1);
const snake = s => s.replace(/[A-Z]/g, c => '_' + c.toLowerCase());
const indent = (text, n) => text.split('\n').map(line => line && ' '.repeat(n) + line).join('\n');
const sorted = object => Object.entries(object).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : 1);

export function modifierNames(bits) {
  const names = [];
  if (bits & 1) names.push('Alt');
  if (bits & 2 || bits & 4) names.push('ControlOrMeta');
  if (bits & 8) names.push('Shift');
  return names;
}
function clickOptions({button, modifiers, clickCount, position}) {
  return {
    ...(button !== 'left' && {button}),
    ...(modifiers && {modifiers:modifierNames(modifiers)}),
    ...(clickCount > 2 && {clickCount}),
    ...(position && {position}),
  };
}

function jsValue(value) {
  if (typeof value === 'string') return quoteJS(value);
  if (Array.isArray(value)) return '[' + value.map(jsValue).join(', ') + ']';
  if (typeof value !== 'object') return String(value);
  const lines = sorted(value).map(([k, v]) => indent(k + ': ' + jsValue(v), 2));
  return lines.length ? '{\n' + lines.join(',\n') + '\n}' : '';
}
const pyValue = v => typeof v === 'boolean' ? (v ? 'True' : 'False') : JSON.stringify(v);
const pyArgs = object => sorted(object).map(([k, v]) => snake(k) + '=' + pyValue(v));

const template = text => '`' + text.replace(/[`\\]|\$\{/g, c => '\\' + c) + '`';
function javascript(test) {
  return {
    action({alias, action:a, signals}) {
      const target = a.selector === undefined ? '' : alias + '.' + formatLocator('javascript', a.selector);
      const expected = (method, ...args) => 'await expect(' + target + ').' + method + '(' + args.join(', ') + ');';
      let body;
      switch (a.name) {
        case 'openPage': body = test && alias === 'page' ? '' : 'const ' + alias + ' = await context.newPage();'; break;
        case 'closePage': body = 'await ' + alias + '.close();'; break;
        case 'navigate': body = 'await ' + alias + '.goto(' + quoteJS(a.url) + ');'; break;
        case 'click': body = 'await ' + target + (a.clickCount === 2 ? '.dblclick(' : '.click(') + jsValue(clickOptions(a)) + ');'; break;
        case 'fill': body = 'await ' + target + '.fill(' + quoteJS(a.text) + ');'; break;
        case 'press': body = 'await ' + target + '.press(' + quoteJS(a.key) + ');'; break;
        case 'select': body = 'await ' + target + '.selectOption(' + jsValue(a.options.length === 1 ? a.options[0] : a.options) + ');'; break;
        case 'setInputFiles': body = 'await ' + target + '.setInputFiles(' + jsValue(a.files.length === 1 ? a.files[0] : a.files) + ');'; break;
        case 'hover': case 'check': case 'uncheck': body = 'await ' + target + '.' + a.name + '();'; break;
        case 'assertVisible': body = expected('toBeVisible'); break;
        case 'assertText': body = expected('toContainText', quoteJS(a.text)); break;
        case 'assertValue': body = a.value ? expected('toHaveValue', quoteJS(a.value)) : expected('toBeEmpty'); break;
        case 'assertChecked': body = expected(a.checked ? 'toBeChecked' : 'not.toBeChecked'); break;
        case 'assertSnapshot': {
          const lines = template(a.ariaSnapshot);
          body = expected('toMatchAriaSnapshot', !lines.includes('\n') ? lines : '`\n' + indent(lines.slice(1, -1), 2) + '\n  `');
        }
      }
      if (!test && a.name.startsWith('assert')) return body.replace(/^/gm, '// ');
      const {dialog, popup, download} = signals;
      if (popup) body = 'const ' + popup + "Promise = " + alias + ".waitForEvent('popup');\n" + body + '\nconst ' + popup + ' = await ' + popup + 'Promise;';
      if (download) body = 'const ' + download + 'Promise = ' + alias + ".waitForEvent('download');\n" + body + '\nconst ' + download + ' = await ' + download + 'Promise;';
      if (dialog) body = alias + ".once('dialog', dialog => {\n  console.log(`Dialog message: ${dialog.message()}`);\n  dialog.dismiss().catch(() => {});\n});\n" + body;
      return body;
    },
    actionIndent: 2,
    header({browserName, launchOptions, contextOptions, deviceName}) {
      let options = jsValue(contextOptions);
      if (deviceName) options = '{\n  ...devices[' + quoteJS(deviceName) + '],' + (options ? options.slice(1) : '\n}');
      const imports = deviceName ? ', devices' : '';
      if (test) return 'import { test, expect' + imports + " } from '@playwright/test';\n" + (options && '\ntest.use(' + options + ');\n') + "\ntest('test', async ({ page }) => {";
      return 'const { ' + browserName + imports + " } = require('playwright');\n\n(async () => {\n" +
        indent('const browser = await ' + browserName + '.launch(' + jsValue(launchOptions) + ');\nconst context = await browser.newContext(' + options + ');', 2);
    },
    footer({saveStorage}) {
      if (test) return '});';
      return '\n  // ---------------------\n' + (saveStorage ? '  await context.storageState({ path: ' + quoteJS(saveStorage) + ' });\n' : '') +
        '  await context.close();\n  await browser.close();\n})();';
    },
  };
}

function python(flavor) {
  const isAsync = flavor === 'async', pytest = flavor === 'pytest';
  const wait = isAsync ? 'await ' : '';
  return {
    action({alias, action:a, signals}) {
      const target = a.selector === undefined ? '' : alias + '.' + formatLocator('python', a.selector);
      const expected = (method, value) => wait + 'expect(' + target + ').' + method + '(' + (value === undefined ? '' : pyValue(value)) + ')';
      const call = (method, ...args) => wait + target + '.' + method + '(' + args.join(', ') + ')';
      let body;
      switch (a.name) {
        case 'openPage': body = pytest && alias === 'page' ? '' : alias + ' = ' + wait + (pytest ? 'page.context' : 'context') + '.new_page()'; break;
        case 'closePage': body = wait + alias + '.close()'; break;
        case 'navigate': body = wait + alias + '.goto(' + pyValue(a.url) + ')'; break;
        case 'click': body = call(a.clickCount === 2 ? 'dblclick' : 'click', ...pyArgs(clickOptions(a))); break;
        case 'fill': body = call('fill', pyValue(a.text)); break;
        case 'press': body = call('press', pyValue(a.key)); break;
        case 'select': body = call('select_option', list(a.options)); break;
        case 'setInputFiles': body = call('set_input_files', list(a.files)); break;
        case 'hover': case 'check': case 'uncheck': body = call(a.name); break;
        case 'assertVisible': body = expected('to_be_visible'); break;
        case 'assertText': body = expected('to_contain_text', a.text); break;
        case 'assertValue': body = a.value ? expected('to_have_value', a.value) : expected('to_be_empty'); break;
        case 'assertChecked': body = expected(a.checked ? 'to_be_checked' : 'not_to_be_checked'); break;
        case 'assertSnapshot': body = expected('to_match_aria_snapshot', a.ariaSnapshot);
      }
      const {dialog, popup, download} = signals;
      for (const [kind, name] of [['popup', popup], ['download', download]]) {
        if (name) body = (isAsync ? 'async ' : '') + 'with ' + alias + '.expect_' + kind + '() as ' + name + '_info:\n' + indent(body, 4) +
          '\n' + name + ' = ' + wait + name + '_info.value';
      }
      if (dialog) body = alias + '.once("dialog", lambda dialog: dialog.dismiss())\n' + body;
      return body;
    },
    actionIndent: 4,
    header({browserName, launchOptions, contextOptions, deviceName}) {
      const base = deviceName ? ['**playwright.devices[' + pyValue(deviceName) + ']'] : [];
      const args = [...base, ...pyArgs(contextOptions)].join(', ');
      if (pytest) {
        const fixture = args && '@pytest.fixture(scope="session")\ndef browser_context_args(browser_context_args, playwright):\n    return {' +
          [...base, ...sorted(contextOptions).map(([k, v]) => JSON.stringify(snake(k)) + ': ' + pyValue(v))].join(', ') + '}\n\n\n';
        return (args && 'import pytest\n') + 'import re\nfrom playwright.sync_api import Page, expect\n\n\n' + fixture + 'def test_example(page: Page) -> None:';
      }
      return (isAsync ? 'import asyncio\n' : '') + 'import re\nfrom playwright.' + (isAsync ? 'async' : 'sync') + '_api import Playwright, ' +
        (isAsync ? 'async' : 'sync') + '_playwright, expect\n\n\n' + (isAsync ? 'async ' : '') + 'def run(playwright: Playwright) -> None:\n' +
        '    browser = ' + wait + 'playwright.' + browserName + '.launch(' + pyArgs(launchOptions).join(', ') + ')\n' +
        '    context = ' + wait + 'browser.new_context(' + args + ')';
    },
    footer({saveStorage}, empty) {
      if (pytest) return empty ? '    pass\n' : '';
      return '\n    # ---------------------\n' + (saveStorage ? '    ' + wait + 'context.storage_state(path=' + pyValue(saveStorage) + ')\n' : '') +
        '    ' + wait + 'context.close()\n    ' + wait + 'browser.close()\n\n\n' +
        (isAsync ? 'async def main() -> None:\n    async with async_playwright() as playwright:\n        await run(playwright)\n\n\nasyncio.run(main())\n'
          : 'with sync_playwright() as playwright:\n    run(playwright)\n');
    },
  };
  function list(values) { return pyValue(values.length === 1 ? values[0] : values).replaceAll('","', '", "'); }
}

function java(junit) {
  const value = v => JSON.stringify(v);
  function setters(object) {
    return sorted(object).map(([k, v]) => {
      if (k === 'viewport') return '.setViewportSize(' + v.width + ', ' + v.height + ')';
      if (k === 'httpCredentials') return '.setHttpCredentials(' + value(v.username) + ', ' + value(v.password) + ')';
      if (k === 'position') return '.setPosition(' + v.x + ', ' + v.y + ')';
      if (k === 'geolocation') return '.setGeolocation(' + v.latitude + ', ' + v.longitude + ')';
      if (k === 'colorScheme') return '.setColorScheme(ColorScheme.' + v.toUpperCase().replaceAll('-', '_') + ')';
      if (k === 'storageState') return '.setStorageStatePath(Paths.get(' + value(v) + '))';
      if (k === 'permissions') return '.setPermissions(Arrays.asList(' + v.map(value).join(', ') + '))';
      if (k === 'button') return '.setButton(MouseButton.' + v.toUpperCase() + ')';
      if (k === 'modifiers') return '.setModifiers(Arrays.asList(' + v.map(m => 'KeyboardModifier.' + m.toUpperCase()).join(', ') + '))';
      return '.set' + title(k) + '(' + value(v) + ')';
    });
  }
  const options = (type, object, depth) => {
    const lines = setters(object);
    return lines.length ? 'new ' + type + '()\n' + indent(lines.join('\n'), depth) : '';
  };
  return {
    action({alias, action:a, signals}) {
      const target = a.selector === undefined ? '' : alias + '.' + formatLocator('java', a.selector);
      const expected = (method, text) => 'assertThat(' + target + ').' + method + '(' + (text === undefined ? '' : value(text)) + ');';
      let body;
      switch (a.name) {
        case 'openPage': body = junit && alias === 'page' ? '' : 'Page ' + alias + ' = ' + (junit ? 'page.context()' : 'context') + '.newPage();'; break;
        case 'closePage': body = alias + '.close();'; break;
        case 'navigate': body = alias + '.navigate(' + value(a.url) + ');'; break;
        case 'click': {
          const method = a.clickCount === 2 ? 'dblclick' : 'click';
          body = target + '.' + method + '(' + options('Locator.' + title(method) + 'Options', clickOptions(a), 2) + ');'; break;
        }
        case 'fill': body = target + '.fill(' + value(a.text) + ');'; break;
        case 'press': body = target + '.press(' + value(a.key) + ');'; break;
        case 'select': body = target + '.selectOption(' + (a.options.length === 1 ? value(a.options[0]) : 'new String[] {' + a.options.map(value).join(', ') + '}') + ');'; break;
        case 'setInputFiles': {
          const paths = a.files.map(file => 'Paths.get(' + value(file) + ')');
          body = target + '.setInputFiles(' + (paths.length === 1 ? paths[0] : paths.length ? 'new Path[] {' + paths.join(', ') + '}' : 'new Path[0]') + ');'; break;
        }
        case 'hover': case 'check': case 'uncheck': body = target + '.' + a.name + '();'; break;
        case 'assertVisible': body = expected('isVisible'); break;
        case 'assertText': body = expected('containsText', a.text); break;
        case 'assertValue': body = a.value ? expected('hasValue', a.value) : expected('isEmpty'); break;
        case 'assertChecked': body = expected(a.checked ? 'isChecked' : 'not().isChecked'); break;
        case 'assertSnapshot': body = expected('matchesAriaSnapshot', a.ariaSnapshot);
      }
      const {dialog, popup, download} = signals;
      if (popup) body = 'Page ' + popup + ' = ' + alias + '.waitForPopup(() -> {\n' + indent(body, 2) + '\n});';
      if (download) body = 'Download ' + download + ' = ' + alias + '.waitForDownload(() -> {\n' + indent(body, 2) + '\n});';
      if (dialog) body = alias + '.onceDialog(dialog -> {\n  System.out.println(String.format("Dialog message: %s", dialog.message()));\n  dialog.dismiss();\n});\n' + body;
      return body;
    },
    actionIndent: junit ? 4 : 6,
    header({browserName, launchOptions, contextOptions, deviceName}, body) {
      const {defaultBrowserType, screen, ...device} = devices[deviceName] ?? {};
      const context = options('Browser.NewContextOptions', {...device, ...contextOptions}, 2);
      const paths = /\bPaths?\b/.test(body + context) ? 'import java.nio.file.*;\n' : '';
      const patterns = body.includes('Pattern.compile(') ? 'import java.util.regex.Pattern;\n' : '';
      if (junit) return paths + patterns + `import com.microsoft.playwright.junit.UsePlaywright;
import com.microsoft.playwright.Page;
import com.microsoft.playwright.options.*;

import org.junit.jupiter.api.*;
import static com.microsoft.playwright.assertions.PlaywrightAssertions.*;

@UsePlaywright
public class TestExample {
  @Test
  void test(Page page) {`;
      return paths + patterns + `import com.microsoft.playwright.*;
import com.microsoft.playwright.options.*;
import static com.microsoft.playwright.assertions.PlaywrightAssertions.assertThat;
import java.util.*;

public class Example {
  public static void main(String[] args) {
    try (Playwright playwright = Playwright.create()) {
` + indent('Browser browser = playwright.' + browserName + '().launch(' + options('BrowserType.LaunchOptions', launchOptions, 2) +
        ');\nBrowserContext context = browser.newContext(' + context + ');', 6);
    },
    footer: ({saveStorage}) => junit ? '  }\n}' :
      (saveStorage ? '      context.storageState(new BrowserContext.StorageStateOptions().setPath(' + value(saveStorage) + '));\n' : '') + '    }\n  }\n}',
  };
}

function csharp(framework) {
  function value(v, key) {
    if (key === 'colorScheme') return 'ColorScheme.' + v.split('-').map(title).join('');
    if (key === 'button') return 'MouseButton.' + title(v);
    if (key === 'modifiers') return 'new[] { ' + v.map(m => 'KeyboardModifier.' + m).join(', ') + ' }';
    if (Array.isArray(v)) return 'new[] { ' + v.map(item => value(item)).join(', ') + ' }';
    if (key === 'latitude' || key === 'longitude') return v + 'm';
    return typeof v === 'object' ? object(v) : JSON.stringify(v);
  }
  const names = {viewport:'ViewportSize', storageState:'StorageStatePath'};
  function object(v) {
    const lines = sorted(v).map(([k, item]) => (names[k] || title(k)) + ' = ' + value(item, k) + ',');
    return lines.length ? 'new()\n{\n' + indent(lines.join('\n'), 4) + '\n}' : '';
  }
  return {
    action({alias, action:a, signals}) {
      const page = framework && alias === 'page' ? 'Page' : alias;
      const target = a.selector === undefined ? '' : page + '.' + formatLocator('csharp', a.selector);
      const expected = (method, text) => 'await Expect(' + target + ').' + method + 'Async(' + (text === undefined ? '' : value(text)) + ');';
      const call = (method, text = '') => 'await ' + target + '.' + method + 'Async(' + text + ');';
      let body;
      switch (a.name) {
        case 'openPage': body = framework && alias === 'page' ? '' : 'var ' + alias + ' = await ' + (framework ? 'Context' : 'context') + '.NewPageAsync();'; break;
        case 'closePage': body = 'await ' + page + '.CloseAsync();'; break;
        case 'navigate': body = 'await ' + page + '.GotoAsync(' + value(a.url) + ');'; break;
        case 'click': body = call(a.clickCount === 2 ? 'DblClick' : 'Click', object(clickOptions(a))); break;
        case 'fill': body = call('Fill', value(a.text)); break;
        case 'press': body = call('Press', value(a.key)); break;
        case 'select': body = call('SelectOption', value(a.options)); break;
        case 'setInputFiles': body = call('SetInputFiles', value(a.files)); break;
        case 'hover': case 'check': case 'uncheck': body = call(title(a.name)); break;
        case 'assertVisible': body = expected('ToBeVisible'); break;
        case 'assertText': body = expected('ToContainText', a.text); break;
        case 'assertValue': body = a.value ? expected('ToHaveValue', a.value) : expected('ToBeEmpty'); break;
        case 'assertChecked': body = expected(a.checked ? 'ToBeChecked' : 'Not.ToBeChecked'); break;
        case 'assertSnapshot': body = expected('ToMatchAriaSnapshot', a.ariaSnapshot);
      }
      const {dialog, popup, download} = signals;
      for (const [kind, name] of [['Popup', popup], ['Download', download]])
        if (name) body = 'var ' + name + ' = await ' + page + '.RunAndWaitFor' + kind + 'Async(async () =>\n{\n' + indent(body, 4) + '\n});';
      if (dialog) {
        const handler = alias + '_Dialog' + (dialog === 'dialog' ? '' : dialog.slice(6)) + '_EventHandler';
        body = 'void ' + handler + '(object sender, IDialog dialog)\n{\n    Console.WriteLine($"Dialog message: {dialog.Message}");\n    dialog.DismissAsync();\n    ' +
          page + '.Dialog -= ' + handler + ';\n}\n' + page + '.Dialog += ' + handler + ';\n' + body;
      }
      return body;
    },
    actionIndent: framework ? 8 : 0,
    header({browserName, launchOptions, contextOptions, deviceName}, body) {
      const regex = body.includes('new Regex(') ? 'using System.Text.RegularExpressions;\n' : '';
      let context;
      if (!deviceName) {
        context = object(contextOptions);
      } else if (!sorted(contextOptions).length) {
        context = (framework ? 'Playwright' : 'playwright') + '.Devices[' + value(deviceName) + ']';
      } else {
        // The CLI passes only overrides. Expand the preset without its launch metadata or host scale.
        const {defaultBrowserType, deviceScaleFactor, ...device} = devices[deviceName];
        if (browserName === 'webkit' && process.platform === 'linux') {
          delete device.hasTouch;
          delete device.isMobile;
        }
        context = object({...device, ...contextOptions});
      }
      if (framework) {
        const [name, before, attribute] = {
          nunit: ['NUnit', '[Parallelizable(ParallelScope.Self)]\n[TestFixture]\n', 'Test'],
          mstest: ['MSTest', '[TestClass]\n', 'TestMethod'],
          xunit: ['Xunit', '', 'Fact'],
        }[framework];
        return regex + 'using Microsoft.Playwright.' + name + ';\nusing Microsoft.Playwright;\n' + (framework === 'xunit' ? 'using Xunit;\n' : '') + '\n' + before +
          'public class Tests : PageTest\n{\n' + (context && '    public override BrowserNewContextOptions ContextOptions()\n    {\n' + indent('return ' + context + ';', 8) + '\n    }\n\n') +
          '    [' + attribute + ']\n    public async Task MyTest()\n    {';
      }
      return regex + 'using Microsoft.Playwright;\nusing System;\nusing System.Threading.Tasks;\n\nusing var playwright = await Playwright.CreateAsync();\n' +
        'await using var browser = await playwright.' + title(browserName) + '.LaunchAsync(' + object(launchOptions) + ');\nvar context = await browser.NewContextAsync(' + context + ');';
    },
    footer: ({saveStorage}) => framework ? '    }\n}\n' :
      saveStorage ? '\nawait context.StorageStateAsync(new()\n{\n    Path = ' + value(saveStorage) + '\n});\n' : '',
  };
}

const jsonl = {
  action: ({action, signals, pageGuid}) => JSON.stringify({
    ...action, ...(action.selector !== undefined && {locator:describeLocator(action.selector)}),
    signals:Object.entries(signals).map(([name, alias]) => ({name, ...(typeof alias === 'string' && {alias})})), pageGuid,
  }),
  actionIndent: 0,
  header: options => JSON.stringify(options),
  footer: () => '',
};

export const languages = [
  {id:'playwright-test', label:'Test Runner', group:'Node.js', locator:'javascript', ...javascript(true)},
  {id:'javascript', label:'Library', group:'Node.js', locator:'javascript', ...javascript(false)},
  {id:'python-pytest', label:'Pytest', group:'Python', locator:'python', ...python('pytest')},
  {id:'python', label:'Library', group:'Python', locator:'python', ...python('sync')},
  {id:'python-async', label:'Library Async', group:'Python', locator:'python', ...python('async')},
  {id:'csharp-mstest', label:'MSTest', group:'.NET C#', locator:'csharp', ...csharp('mstest')},
  {id:'csharp-nunit', label:'NUnit', group:'.NET C#', locator:'csharp', ...csharp('nunit')},
  {id:'csharp-xunit', label:'xUnit', group:'.NET C#', locator:'csharp', ...csharp('xunit')},
  {id:'csharp', label:'Library', group:'.NET C#', locator:'csharp', ...csharp('')},
  {id:'java-junit', label:'JUnit', group:'Java', locator:'java', ...java(true)},
  {id:'java', label:'Library', group:'Java', locator:'java', ...java(false)},
  {id:'jsonl', label:'JSONL', group:'', locator:'javascript', ...jsonl},
];
export function findLanguage(id) {
  const language = languages.find(item => item.id === id);
  if (!language) throw Error('Unknown codegen language: ' + id);
  return language;
}
export const actionCode = (entry, id = 'playwright-test') => findLanguage(id).action(entry);

// Replay recorded traffic before the first navigation. Keep recording options
// out of the replay context so it cannot overwrite the archive.
function harRoute(id, {path, urlFilter}) {
  const file = JSON.stringify(path);
  const glob = JSON.stringify(urlFilter);
  if (id === 'playwright-test' || id === 'javascript') {
    const target = id === 'javascript' ? 'context' : 'page';
    const options = urlFilter ? ', {\n  url: ' + quoteJS(urlFilter) + '\n}' : '';
    return 'await ' + target + '.routeFromHAR(' + quoteJS(path) + options + ');';
  }
  if (id.startsWith('python')) {
    const target = id === 'python-pytest' ? 'page' : 'context';
    return (id === 'python-async' ? 'await ' : '') + target + '.route_from_har(' +
      file + (urlFilter ? ', url=' + glob : '') + ')';
  }
  if (id === 'java' || id === 'java-junit') {
    const [target, type] = id === 'java-junit' ? ['page', 'Page'] : ['context', 'BrowserContext'];
    const options = urlFilter ? ', new ' + type + '.RouteFromHAROptions()\n  .setUrl(' + glob + ')' : '';
    return target + '.routeFromHAR(Paths.get(' + file + ')' + options + ');';
  }
  if (id.startsWith('csharp')) {
    const target = id === 'csharp' ? 'context' : 'Context';
    return 'await ' + target + '.RouteFromHARAsync(' + file + (urlFilter ? ', new()\n{\n    Url = ' + glob + ',\n}' : '') + ');';
  }
}

export function generateSource(language, entries, options) {
  const actions = [];
  for (const entry of entries) {
    const code = language.action(entry);
    if (!code) continue;
    const line = indent(code, language.actionIndent);
    // An automatic check is a signal of the preceding action.
    if (entry.action.automatic && actions.length) actions[actions.length - 1] += '\n' + line;
    else actions.push(line);
  }
  const route = options.recordHar && harRoute(language.id, options.recordHar);
  if (route) actions.unshift(indent(route, language.actionIndent));
  const header = language.header(options, actions.join('\n'));
  const footer = language.footer(options, !actions.length);
  return {id:language.id, label:language.label, group:language.group, isRecorded:true, header, footer, actions,
    text:[header, ...actions, footer].filter((part, i) => part || i < 1).join('\n') + (language.id === 'python-pytest' && !footer ? '\n' : '')};
}
