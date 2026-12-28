import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logCalls } from '../logger.js';
import * as engines from '../index.js';

function recorder() {
  const entries = [];
  return {entries, messages: () => entries.map(entry => entry[2]),
    isEnabled: (name, severity) => severity !== 'verbose', log: (...entry) => entries.push(entry)};
}

test('logger names calls and omits arguments, results and errors', async () => {
  const logger = recorder();
  const page = {
    async fill() { return 'secret-result'; },
    async click() { throw Error('secret-error'); },
    async check() {},
    setChecked() { return this.check(); },
  };
  logCalls(page, 'page', logger);
  assert.equal(await page.fill('#password', 'secret-argument'), 'secret-result');
  await assert.rejects(page.click('#secret'), /secret-error/);
  await page.setChecked('#secret', true);
  assert.deepEqual(logger.messages(), [
    '=> page.fill started', '<= page.fill succeeded',
    '=> page.click started', '<= page.click failed',
    '=> page.setChecked started', '<= page.setChecked succeeded',
  ]);
  assert.doesNotMatch(JSON.stringify(logger.entries), /secret/);
});

test('logger respects isEnabled and a failing sink does not affect calls', async () => {
  for (const logger of [
    {isEnabled: () => false, log: () => assert.fail('disabled')},
    {isEnabled: () => true, log: () => { throw Error('sink'); }},
    {isEnabled: () => { throw Error('sink'); }, log() {}},
  ]) {
    const page = {async title() { return 'ok'; }};
    logCalls(page, 'page', logger);
    assert.equal(await page.title(), 'ok');
  }
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' logs browser and context calls', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const browserLog = recorder(), contextLog = recorder();
    const browser = await engines[name].launch({logger: browserLog});
    t.after(() => browser.close());
    await (await browser.newContext()).newPage();
    const page = await (await browser.newContext({logger: contextLog})).newPage();
    await page.setContent('<button>secret-text</button>');
    await page.locator('button').click();
    for (const message of ['=> browser.newContext started', '<= browser.newContext succeeded'])
      assert.ok(browserLog.messages().includes(message));
    assert.ok(browserLog.messages().includes('<= browserContext.newPage succeeded'));
    assert.ok(contextLog.messages().includes('<= page.setContent succeeded'));
    assert.ok(contextLog.messages().includes('<= page.click succeeded'));
    assert.ok(!browserLog.messages().some(message => message.includes('page.click')));
    assert.doesNotMatch(JSON.stringify([browserLog.entries, contextLog.entries]), /secret/);
  });
}
