import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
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

// Later commands can arrive before the driver has started its browser.
test('the driver answers commands which arrive in one block', {skip:!process.env.CHROMIUM, timeout:20000}, async t => {
  const child = spawn('./form-test', [], {env:{...process.env, BLOOD_DRIVER_MODE:'1', BLOOD_ENGINE:'chromium'}, stdio:['pipe', 'pipe', 'ignore']});
  const closed = once(child, 'close');
  t.after(() => { child.stdin.end(); return closed; });
  child.stdin.write(['1', '2', '3'].map(id => JSON.stringify({id, method:'browser.version'}) + '\n').join(''));
  const answered = [];
  for await (const line of createInterface({input:child.stdout})) {
    const {id, ok} = JSON.parse(line);
    if (id && ok) answered.push(id);
    if (answered.length === 3) break;
  }
  assert.deepEqual(answered, ['1', '2', '3']);
});
