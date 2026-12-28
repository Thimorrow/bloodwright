import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' reports the launched browser version and type', {
    skip: !process.env[name.toUpperCase()], timeout: 45000,
  }, async () => {
    const type = engines[name];
    const executable = type.executablePath();
    accessSync(executable, constants.X_OK);

    const browser = await type.launch();
    try {
      assert.equal(browser.browserType(), type);
      assert.equal(type.name(), name);
      assert.deepEqual(browser.contexts(), []);
      const version = browser.version();
      assert.match(version, /^\d+\.\d+/);

      const page = await browser.newPage();
      assert.equal(await page.evaluate(() => document.URL), 'about:blank');
      if (name === 'webkit') {
        const userAgent = await page.evaluate(() => navigator.userAgent);
        assert.equal(version, userAgent.match(/\bVersion\/([^\s]+)/)?.[1]);
      } else {
        const output = execFileSync(executable, ['--version'], {encoding:'utf8', timeout:10000});
        assert.equal(version, output.match(/\b(\d+\.\d+\S*)/)?.[1]);
      }

      const override = await browser.newPage({userAgent:'test user agent'});
      assert.equal(await override.evaluate(() => navigator.userAgent), 'test user agent');
      assert.equal(browser.version(), version);
      await browser.close();
      assert.equal(browser.version(), version);
    } finally {
      if (browser.isConnected()) await browser.close();
    }
  });
}

test('launch rejects a missing executable before starting a browser', async () => {
  await assert.rejects(engines.chromium.launch({executablePath:resolve('missing-browser')}), /spawn ENOENT/);
});

test('closing the driver before the first browser command does not start a missing executable', {
  skip: !existsSync(process.env.BLOOD_DRIVER || './form-test'), timeout: 10000,
}, async t => {
  const browser = await engines.chromium.launch({driverPath:process.env.BLOOD_DRIVER || './form-test', executablePath:resolve('missing-browser')});
  t.after(() => browser.isConnected() && browser.close());
  assert.equal(browser.version(), '');
  await browser.close();
  assert.equal(browser.isConnected(), false);
});
