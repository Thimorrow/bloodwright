// Record a page and keep the generated source up to date in a file or on stdout.
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import * as engines from './index.js';
import { findLanguage } from './recorder/codegen.js';
import { Recorder } from './recorder/index.js';

const usage = `Usage: ./pw codegen [options] [url]
  --browser chromium|firefox|webkit|blood   --target LANGUAGE   --output FILE
  --user-data-dir DIRECTORY
  --test-id-attribute NAME            --color-scheme light|dark
  --viewport-size WIDTH,HEIGHT        --geolocation LATITUDE,LONGITUDE
  --device NAME                       --http-credentials USER:PASSWORD
  Credentials are included in the generated source.
  --lang LOCALE   --timezone ID       --user-agent TEXT
  --load-storage FILE                 --save-storage FILE
  --save-har FILE                     --save-har-glob GLOB
  --proxy-server URL                 C# library target`;
// Known upstream options. Refuse them instead of printing a context which was not used.
const unsupported = ['channel'];

function fail(message) { console.error(message); process.exit(2); }
function pair(name, value) {
  const list = value.split(',').map(Number);
  if (list.length !== 2 || !list.every(Number.isFinite)) fail('Invalid --' + name + ': ' + value);
  return list;
}
async function main() {
  const string = {type:'string'};
  let parsed;
  try {
    parsed = parseArgs({args:process.argv.slice(2), allowPositionals:true, options:{
      help:{type:'boolean', short:'h'}, browser:{...string, short:'b'}, target:{...string, default:'playwright-test'}, output:{...string, short:'o'},
      device:string, 'user-data-dir':string, 'http-credentials':string,
      ...Object.fromEntries(['test-id-attribute','color-scheme','viewport-size','geolocation','lang','timezone','user-agent','load-storage','save-storage','save-har','save-har-glob','proxy-server',...unsupported].map(name => [name, string])),
    }});
  } catch (error) { fail(error.message + '\n' + usage); }
  const {values, positionals} = parsed;
  if (values.help) return console.log(usage);
  for (const name of unsupported) if (values[name] !== undefined) fail('--' + name + ' is not supported by Playwright in Blood');
  if (positionals.length > 1) fail(usage);
  if (values.device !== undefined && !Object.hasOwn(engines.devices, values.device))
    fail('Unknown device: ' + values.device);
  const {defaultBrowserType, ...device} = engines.devices[values.device] ?? {};
  values.browser ??= defaultBrowserType ?? 'chromium';
  if (!['chromium','firefox','webkit','blood'].includes(values.browser)) fail('Unknown browser: ' + values.browser);
  try { findLanguage(values.target); } catch (error) { fail(error.message); }

  if (values['save-har-glob'] !== undefined && !values['save-har']) fail('--save-har-glob requires --save-har');
  if (values['save-har'] === '' || values['save-har-glob'] === '') fail('Expected a non-empty HAR path and glob');
  const recordHar = values['save-har'] ? {path:values['save-har'], urlFilter:values['save-har-glob']} : undefined;
  const options = {};   // Passed to newContext() here, and printed.
  const emulated = {};  // Applied to every page here, and printed as context options.
  if (values['http-credentials'] !== undefined) {
    const raw = values['http-credentials'];
    const index = raw.indexOf(':');
    if (index < 0) fail('Expected --http-credentials USER:PASSWORD');
    options.httpCredentials = {username:raw.slice(0, index), password:raw.slice(index + 1)};
  }
  if (values.lang) options.locale = values.lang;
  if (values.timezone) options.timezoneId = values.timezone;
  if (values['user-agent']) options.userAgent = values['user-agent'];
  if (values['load-storage']) options.storageState = values['load-storage'];
  if (values.geolocation) {
    const [latitude, longitude] = pair('geolocation', values.geolocation);
    options.geolocation = {latitude, longitude};
    options.permissions = ['geolocation'];
  }
  if (values['color-scheme']) emulated.colorScheme = values['color-scheme'];
  if (values['viewport-size']) {
    const [width, height] = pair('viewport-size', values['viewport-size']);
    emulated.viewport = {width, height};
  }
  const emulate = async page => {
    if (emulated.colorScheme) await page.emulateMedia({colorScheme:emulated.colorScheme});
    if (emulated.viewport) await page.setViewportSize(emulated.viewport);
  };

  const launchOptions = {headless:false};
  if (values['proxy-server'] !== undefined) {
    if (values.target !== 'csharp') fail('--proxy-server currently requires --target=csharp');
    launchOptions.proxy = {server:values['proxy-server']};
  }
  const engine = engines[values.browser];
  const contextOptions = {...device, ...options, recordHar};
  const profile = values['user-data-dir'];
  const persistent = profile ? await engine.launchPersistentContext(profile, {...contextOptions, proxy:launchOptions.proxy}) : undefined;
  const browser = persistent ? persistent.browser() : await engine.launch({proxy:launchOptions.proxy});
  let closing;
  const close = () => closing ??= (async () => {
    try {
      if (values['save-storage'] && !context.isClosed()) await context.storageState({path:values['save-storage']});
      if (recordHar && !context.isClosed()) await context.close();
    }
    finally { await browser.close(); }
  })();
  let context;
  try {
    context = persistent ?? await browser.newContext(contextOptions);
    let printed;
    await Recorder.for(context).show({
      window:false, language:values.target, testIdAttributeName:values['test-id-attribute'],
      sourceOptions:{recordHar, launchOptions, deviceName:values.device, contextOptions:{...options, ...emulated}, saveStorage:values['save-storage']},
      onSource(source) {
        if (source === printed) return;
        printed = source;
        if (values.output) writeFileSync(values.output, source);
        else console.log(source + '\n');
      },
    });
    context.on('page', page => emulate(page).catch(error => { if (!page.isClosed()) console.error(error.message); }));
    const page = context.pages()[0] ?? await context.newPage();
    await emulate(page);
    if (positionals[0]) await page.goto(/^[a-z][a-z\d+.-]*:/i.test(positionals[0]) ? positionals[0] : 'http://' + positionals[0]);
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
  const finish = () => close().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  process.once('SIGINT', finish);
  process.once('SIGTERM', finish);
  const timeout = Number(process.env.PWTEST_CLI_EXIT_AFTER_TIMEOUT);
  if (process.env.PWTEST_CLI_IS_UNDER_TEST && Number.isSafeInteger(timeout) && timeout > 0) {
    setTimeout(finish, timeout);
    return;
  }
  // Ending standard input, or the word "exit", finishes the recording.
  const input = createInterface({input:process.stdin});
  input.on('line', line => { if (line.trim() === 'exit') finish(); });
  if (!process.stdin.isTTY) input.on('close', finish);
}
main().catch(error => { console.error(error); process.exit(1); });
