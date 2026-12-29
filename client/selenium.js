// Launch Chromium through a Selenium 3 or 4 grid on this machine. The grid owns
// the browser process. Bloodwright drives it over CDP and ends the session.
import { fileURLToPath } from 'node:url';
import { adoptPages, checkLaunchArgs, checkTimeout, installCloseHook, watchBrowser, within } from './attachment.js';
import { checkEndpoint, isLoopback, versionURL } from './cdp-endpoint.js';

// The switches of browser.blood without those which ChromeDriver or a debugging
// port replace. The sandbox stays on, so there is no --no-sandbox here.
export const seleniumArguments = [
  '--headless', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--use-mock-keychain', '--password-store=basic', '--force-color-profile=srgb',
  '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding', '--disable-back-forward-cache', '--disable-field-trial-config',
  '--disable-component-extensions-with-background-pages', '--disable-component-update', '--disable-sync',
  '--disable-default-apps', '--disable-extensions', '--disable-breakpad', '--disable-search-engine-choice-screen',
  '--disable-dev-shm-usage', '--disable-hang-monitor', '--disable-ipc-flooding-protection',
  '--disable-popup-blocking', '--disable-prompt-on-repost', '--allow-pre-commit-input', '--no-service-autorun',
  '--metrics-recording-only', '--enable-unsafe-swiftshader', '--disable-infobars',
  '--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
  '--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,SuppressFullscreenFromUnfocusedView,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,OptimizationHints,NetworkTimeServiceQuerying,WebUIOmniboxPopup,WebUIOmniboxAimPopup,AimEnabled,PreconnectToSearch,TcpPortRandomizationWin',
];

export function seleniumURL(options = {}) {
  return (process.env.BLOOD_UPSTREAM_REFERENCE === '1' && options.__testHookSeleniumRemoteURL) || process.env.SELENIUM_REMOTE_URL || '';
}

export function hubURL(value) {
  let url;
  try { url = new URL(value); } catch { throw Error('SELENIUM_REMOTE_URL is not a valid URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || !isLoopback(url.hostname) || !url.port || url.username || url.password || url.search || url.hash)
    throw Error('SELENIUM_REMOTE_URL only supports a loopback address with an explicit port, for example http://127.0.0.1:4444');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

function jsonObject(name) {
  if (!process.env[name]) return {};
  let value;
  try { value = JSON.parse(process.env[name]); } catch {}
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw TypeError(name + ' must be a JSON object');
  return value;
}

export function sessionRequest(args = []) {
  const extra = jsonObject('SELENIUM_REMOTE_CAPABILITIES');
  // Browser options could disable the sandbox or select an existing profile.
  for (const name of ['goog:chromeOptions', 'ms:edgeOptions'])
    if (Object.hasOwn(extra, name)) throw Error(`SELENIUM_REMOTE_CAPABILITIES cannot replace ${name}. Pass args to launch()`);
  const headers = jsonObject('SELENIUM_REMOTE_HEADERS');
  if (Object.values(headers).some(value => typeof value !== 'string')) throw TypeError('SELENIUM_REMOTE_HEADERS must contain string values');
  return {
    headers,
    capabilities:{browserName:'chrome', ...extra, 'goog:chromeOptions':{args:[...seleniumArguments,
      ...args.filter(arg => !arg.startsWith('--remote-debugging-port=')), '--remote-debugging-port=0']}},
  };
}

// Selenium 4 prefers a LAN or container address of its machine. The hub is
// always local, so replace every host and never connect to another machine.
export function sessionEndpoint(capabilities, hub) {
  const options = capabilities?.['goog:chromeOptions'];
  const address = capabilities?.['se:cdp'] || (typeof options === 'string' ? options : options?.debuggerAddress);
  if (typeof address !== 'string' || !address) throw Error('Missing Selenium debugger address: the session does not offer a CDP endpoint');
  const url = new URL(/^(ws|http)s?:\/\//.test(address) ? address : 'http://' + address);
  // debuggerAddress says localhost, but Chrome only listens on IPv4.
  url.hostname = capabilities['se:cdp'] ? new URL(hub).hostname : '127.0.0.1';
  return checkEndpoint(url, ['ws:', 'wss:', 'http:', 'https:']);
}

async function request(url, options, timeout) {
  let response, body;
  try {
    response = await fetch(url, {...options, redirect:'error', signal:AbortSignal.timeout(timeout)});
    body = await response.text();
  } catch (error) {
    throw Error(`Error connecting to Selenium at ${url}: ${error.cause?.message || error.cause?.code || error.message}`, {cause:error});
  }
  if (response.ok) return body;
  let message = body;
  try { const {value} = JSON.parse(body); message = value.localizedMessage || value.message || body; } catch {}
  throw Error(`Error connecting to Selenium at ${url}: ${message}`);
}

// Creating a session can take minutes when all slots of a grid are in use.
export async function openSession({hub, headers, capabilities}) {
  const url = hub + 'session';
  const body = await request(url, {method:'POST', headers:{'Content-Type':'application/json; charset=utf-8', ...headers},
    body:JSON.stringify({capabilities:{alwaysMatch:capabilities}})}, 600000);
  let value;
  try { ({value} = JSON.parse(body)); } catch {}
  if (typeof value?.sessionId !== 'string' || !value.sessionId) throw Error(`Error connecting to Selenium at ${url}: Invalid session response`);
  return {url:url + '/' + encodeURIComponent(value.sessionId), headers, capabilities:value.capabilities};
}

export const closeSession = ({url, headers}, timeout = 30000) => request(url, {method:'DELETE', headers}, timeout);

export async function sessionSocket(session, hub) {
  const endpoint = sessionEndpoint(session.capabilities, hub);
  if (endpoint.protocol.startsWith('ws')) return endpoint.href;
  const version = JSON.parse(await request(versionURL(endpoint), {}, 30000));
  return checkEndpoint(version.webSocketDebuggerUrl, ['ws:', 'wss:']).href;
}

export async function launchSelenium(Browser, type, url, options = {}) {
  if (type.name() !== 'chromium') throw Error('Connecting to SELENIUM_REMOTE_URL is only supported by Chromium');
  if (options.headless === false) throw Error('Selenium launch only supports headless Chromium');
  for (const name of ['proxy', 'env', 'ignoreDefaultArgs'])
    if (options[name]) throw Error(`launch() does not support ${name} with SELENIUM_REMOTE_URL`);
  if (options.channel && options.channel !== 'chrome') throw Error('SELENIUM_REMOTE_URL only supports the chrome channel');
  const timeout = checkTimeout(options.timeout);
  const args = checkLaunchArgs('chromium', options.args) ?? [];
  if (args.some(arg => arg.startsWith('--remote-debugging-port=')))
    throw Error('Selenium manages the debugging port');
  const selenium = {hub:hubURL(url), ...sessionRequest(args)};
  if (options.executablePath) selenium.capabilities['goog:chromeOptions'].binary = options.executablePath;
  const browser = new Browser(type, {...options, engine:'chromium',
    setup:{selenium, timeout, node:process.execPath, transport:fileURLToPath(new URL('./selenium-transport.mjs', import.meta.url))}});
  browser._connected = true;
  // Expiry kills the driver. The transport survives that and ends the session.
  await within(browser, timeout, 'launch', async () => {
    try {
      await browser._driver.ready();
      await browser._driver.run(() => browser._driver.send('browser.connect'));
    } catch (error) {
      const reason = error.message.match(/Error connecting to Selenium at [\s\S]*/)?.[0].trim();
      throw reason ? Error('browserType.launch: ' + reason, {cause:error}) : error;
    }
    const context = await browser._attachContext({}, {noDefaults:false, maxPageAttachTime:5000});
    adoptPages(browser, context);
  });
  await watchBrowser(browser);
  installCloseHook(browser, options);
  return browser;
}
