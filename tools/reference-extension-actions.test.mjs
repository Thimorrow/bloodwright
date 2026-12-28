import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extensionAction } from './reference-extension-actions.mjs';

const origin = 'http://localhost:9001';
const parse = code => extensionAction({code}, origin);

test('reviewed extension actions carry only the locator, URL or worker property', () => {
  assert.deepEqual(parse("p => p.getByRole('button', {name:'Apply'}).click({timeout:5000})"),
    {name:'browser_click', arguments:{timeout:5000, target:'internal:role=button[name="Apply"i]'}});
  assert.deepEqual(parse("async p => { const tab = await p.context().newPage({background:true}); await tab.goto('http://localhost:9001/a'); }"),
    {name:'browser_tabs', arguments:{action:'new', background:true, url:origin + '/a'}});
  assert.deepEqual(parse("async p => { const w = p.workers()[0] ?? await p.waitForEvent('worker'); return await w.evaluate(() => self.workerName); }"),
    {name:'_extension_worker_label', arguments:{property:'workerName'}});
});

test('unsupported extension instructions are rejected before dispatch', () => {
  for (const code of [
    "p => p.getByRole('button', {name:'Apply'}).click({timeout:0})",
    "p => p.getByRole('button', {name:'Apply'}).click({timeout:1.5})",
    "p => p.getByRole('button', {name:unknown}).click()",
    "async p => { const tab = await p.context().newPage({background:true}); await tab.goto('http://localhost:8000/a'); }",
    "async p => { const w = p.workers()[0] ?? await p.waitForEvent('worker'); return await w.evaluate(() => self.location); }",
    "p => { p.click('button'); return 4; }",
  ]) assert.throws(() => parse(code), /Unsupported extension page action/);
});
