// Private UI for trusted inline projects. No listening socket: the page's
// requests are intercepted in its own browser context.
import { randomUUID } from 'node:crypto';
import { writeFileSync, rmSync } from 'node:fs';
import { chromium } from '../client/index.js';
import { runInlineTest, test as base, writeFiles, expect } from './reference-inline.mjs';
import { uiArguments, uiHTML } from './reference-ui-page.mjs';
export { expect };
export { dumpTestTree, traceFrame } from '../.reference/playwright/tests/playwright-test/ui-mode-fixtures.ts';
export const retries = 0;

export const test = base.extend({
  uiPages: async ({}, use) => use(new Map()),
  writeFiles: async ({writeFiles, uiPages}, use) => use(async files => {
    const dir = await writeFiles(files);
    await refresh(uiPages, files);
    return dir;
  }),
  deleteFile: async ({deleteFile, uiPages}, use) => use(async file => {
    await deleteFile(file);
    await refresh(uiPages, {[file]:undefined});
  }),
  createLatch: async ({}, use, info) => use(() => {
    const file = info.outputPath(randomUUID() + '.latch');
    return {open:() => writeFileSync(file, ''), close:() => rmSync(file, {force:true}),
      blockingCode:"while (!require('node:fs').existsSync(" + JSON.stringify(file) + ")) await new Promise(r => setTimeout(r, 50));"};
  }),
  runUITest: async ({uiPages, server}, use, info) => {
    const browser = await chromium.launch();
    const pending = new Set();
    const controller = new AbortController();
    try {
      await use(async (files, env = {}, options = {}) => {
        writeFiles(info, files, true);
        const page = await browser.newPage();
        const sources = {};
        updateSources(sources, files);
        const origin = 'http://127.0.0.1:17891';
        let output = '', active, result;
        const progress = new Map();
        const onStart = event => {
          const [project,file,title] = JSON.parse(event.key);
          progress.set(JSON.stringify([project,file,title]), {project,file,title,status:'running'});
        };
        const onAttempt = (title, project, event) => {
          const [,file] = JSON.parse(event.key);
          progress.set(JSON.stringify([project,file,title]), {project,file,title,status:event.status, duration:event.duration,
            steps:event.steps, stdout:event.stdio?.stdout, stderr:event.stdio?.stderr, annotations:event.annotations});
          return true;
        };
        const execute = async (params, paths = []) => {
          const additionalArgs = paths.map(path => RegExp.escape(path) + '$');
          additionalArgs.push(...uiArguments(options.additionalArgs, params));
          const task = runInlineTest(info, {}, {workers:1, 'repeat-each':1, ...params}, env, {cwd:options.cwd, additionalArgs}, false, {reuse:true, ui:true, reportSteps:true, onAttempt, onStart, signal:active?.signal ?? controller.signal});
          pending.add(task);
          try { return await task; } finally { pending.delete(task); }
        };
        await page.route('**/*', async route => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== origin) return route.abort();
          try {
            if (url.pathname === '/') return route.fulfill({contentType:'text/html', body:uiHTML()});
            if (url.pathname === '/list') {
              const {report} = await execute({list:true, 'only-changed':url.searchParams.has('changed')});
              return route.fulfill({json:{report, sources, fixtureOrigin:new URL(server.PREFIX).origin}});
            }
            if (url.pathname === '/progress') return route.fulfill({json:result ?? {progress:[...progress.values()]}});
            if (url.pathname === '/stop') {
              active?.abort();
              return route.fulfill({json:{}});
            }
            if (url.pathname !== '/run' || request.method() !== 'POST') return route.fulfill({status:404});
            const {files, grep, projects, noDeps, maxFailures} = request.postDataJSON();
            if (active) return route.fulfill({status:409});
            active = new AbortController();
            const run = active;
            const cancel = () => run.abort();
            controller.signal.addEventListener('abort', cancel, {once:true});
            progress.clear();
            result = undefined;
            const params = {grep, ...projects?.length && {project:projects}, ...noDeps && {'no-deps':true},
              ...maxFailures && {'max-failures':maxFailures}};
            execute(params, files).then(({report, output:text}) => {
              output += text;
              result = {report, output:text};
            }, error => {
              result = run.signal.aborted ? {stopped:true, progress:[...progress.values()]} : {error:error.message};
            }).finally(() => {
              controller.signal.removeEventListener('abort', cancel);
              active = undefined;
            });
            return route.fulfill({json:{}});
          } catch (error) { return route.fulfill({status:500, body:error.message}); }
        });
        // A closed UI must not leave its run behind.
        page.on('close', () => active?.abort());
        await page.goto(origin + '/');
        uiPages.set(page, sources);
        const kill = () => page.close();
        return {page, testProcess:{outputLines:() => output.split('\n').filter(l => l.startsWith('%%')).map(l => l.slice(2).trim()), kill, process:{kill}}};
      });
    } finally { controller.abort(); await browser.close(); await Promise.allSettled([...pending]); }
  },
});

function updateSources(sources, files) {
  for (const [file, text] of Object.entries(files)) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    if (typeof text === 'string') sources[file] = text;
    else delete sources[file];
  }
}

async function refresh(pages, changes) {
  for (const [page, sources] of pages) {
    updateSources(sources, changes);
    if (!page.isClosed()) await page.evaluate(files => window.dispatchEvent(new CustomEvent('projectchange', {detail:files})), Object.keys(changes));
  }
}
