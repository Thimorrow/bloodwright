// The pinned Selenium spec imports `oop` from Playwright's bundle to run its
// own driver process. Start Bloodwright instead. No upstream driver is involved.
import { chromium } from '../client/index.js';

export const oop = {
  async start(env) {
    if (Object.keys(env).join() !== 'SELENIUM_REMOTE_URL') throw Error('Unexpected driver environment');
    const browsers = [];
    return {
      playwright:{chromium:{async launch(options) {
        const browser = await chromium.launch({...options, __testHookSeleniumRemoteURL:env.SELENIUM_REMOTE_URL});
        browsers.push(browser);
        return browser;
      }}},
      // Kill the native driver without a browser.close() command.
      async stop() { for (const browser of browsers) browser._driver.abort(Error('Driver stopped')); },
    };
  },
};
