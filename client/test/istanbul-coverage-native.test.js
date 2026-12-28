import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chromium } from '../index.js';

const coverage = count => ({'a.js':{path:'a.js', statementMap:{0:{}}, fnMap:{}, branchMap:{}, s:{0:count}, f:{}, b:{}}});
const hit = (page, count) => page.evaluate(data => { window.__coverage__ = data; }, coverage(count));

// The trace is a ZIP with stored or deflated entries. Find one by name.
async function traceCoverage(path) {
  const { inflateRawSync } = await import('node:zlib');
  const zip = await readFile(path);
  for (let at = zip.readUInt32LE(zip.length - 6); zip.readUInt32LE(at) === 0x02014b50;) {
    const name = zip.toString('utf8', at + 46, at + 46 + zip.readUInt16LE(at + 28));
    if (name === 'trace.coverage') {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + zip.readUInt32LE(at + 20));
      return JSON.parse(zip.readUInt16LE(at + 10) ? inflateRawSync(body) : body);
    }
    at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
}

test('istanbul counters stay in their context and clear between chunks and sessions',
  {skip:!process.env.CHROMIUM, timeout:30000}, async t => {
    const server = createServer((request, response) => response.end('<!doctype html>'));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const directory = await mkdtemp(join(tmpdir(), 'blood-coverage-'));
    t.after(() => rm(directory, {recursive:true, force:true}));
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const url = `http://127.0.0.1:${server.address().port}/`;

    const [first, second] = [await browser.newContext(), await browser.newContext()];
    const pages = [await first.newPage(), await second.newPage()];
    for (const page of pages) await page.goto(url);
    // A page which is already open has hits from before the start.
    await hit(pages[0], 9);
    await Promise.all([first, second].map(context => context.tracing.start({_coverage:true})));
    const chunk = async (context, name) => {
      const path = join(directory, name);
      await context.tracing.stopChunk({path});
      await context.tracing.startChunk();
      return (await traceCoverage(path))?.['a.js'].s[0];
    };
    assert.equal(await chunk(first, 'before.zip'), 0);
    await hit(pages[0], 2);
    await hit(pages[1], 5);
    assert.equal(await chunk(first, 'first.zip'), 2);
    assert.equal(await chunk(second, 'second.zip'), 5);

    // A discarded chunk does not reach the next one.
    await hit(pages[0], 4);
    await first.tracing.stopChunk();
    await first.tracing.startChunk();
    assert.equal(await chunk(first, 'discarded.zip'), undefined);

    // Stopping removes the collector from the open document, and a restart is clean.
    await first.tracing.stop();
    assert.equal(await pages[0].evaluate(() => typeof window.__pwCoverageTake), 'undefined');
    await hit(pages[0], 7);
    await first.tracing.start({_coverage:true});
    const path = join(directory, 'restart.zip');
    await first.tracing.stop({path});
    assert.equal((await traceCoverage(path))['a.js'].s[0], 0);
    await assert.rejects(first.tracing.start({_coverage:1}), /_coverage must be a boolean/);
  });
