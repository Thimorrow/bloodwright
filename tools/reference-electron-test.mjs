import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { _electron } from './reference-electron.mjs';

async function launch(t, file = 'electron-app.js') {
  const dir = await mkdtemp(join(tmpdir(), 'blood-test-app-'));
  let app;
  t.after(async () => {
    try { await app?.close(); }
    finally { await rm(dir, {recursive:true, force:true}); }
  });
  app = await _electron.launch({
    args:[resolve('.reference/playwright/tests/electron', file)],
    env:{...process.env, PWTEST_ELECTRON_USER_DATA_DIR:dir},
  });
  return app;
}

test('concurrent app and context close release a private sandboxed application once', async t => {
  const app = await launch(t, 'electron-window-app.js');
  const page = await app.firstWindow();
  const window = await app.browserWindow(page);
  assert.equal(await window.evaluate(w => w.webContents.getLastWebPreferences().sandbox), true);
  const dir = await app.evaluate(({app}) => app.getPath('userData'));
  assert.ok(existsSync(dir));
  const events = [];
  app.on('close', () => events.push('app'));
  app.context().on('close', () => events.push('context'));
  app.process().on('exit', () => events.push('exit'));
  await Promise.all([app.close(), app.context().close(), app.close()]);
  assert.deepEqual(events.sort(), ['app', 'context', 'exit']);
  assert.equal(existsSync(dir), false);
});

test('main process handles retain identity, reject reuse and preserve literal arguments', async t => {
  const app = await launch(t);
  const value = 'a "quote" and \\ slash\n${process.pid}';
  const handle = await app.evaluateHandle((_, value) => ({value}), value);
  assert.deepEqual(await handle.jsonValue(), {value});
  await handle.dispose();
  await assert.rejects(handle.jsonValue(), /Invalid Electron handle/);
  const closed = app.waitForEvent('close');
  await app.evaluate(({app}) => app.quit());
  await closed;
  assert.equal(app.process().exitCode, 0);
});

test('rejects switches before starting Electron', async () => {
  await assert.rejects(_electron.launch({args:['--disable-gpu']}), /cannot include switches/);
});
