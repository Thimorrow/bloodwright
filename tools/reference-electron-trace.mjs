import { parseTraceZip } from './reference-ui-trace.mjs';
import { traceRendererSource } from './reference-ui-page.mjs';

function actionStep({method, title, params, startTime, endTime}) {
  const label = title ? title.replace(/\{(\w+)\}/g, (_, key) => params[key] ?? '') :
    method.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
  return {title:label, duration:Math.round(endTime - startTime)};
}

// Use the same archive parser, action tree and sandboxed snapshot iframe as
// inline UI mode. The archive is passed as data to a separate Electron app.
export const traceViewerFixtures = {
  showTraceViewer: async ({ sharedApp, newWindow }, use) => {
    const pages = [];
    try {
      await use(async file => {
        const traceData = await parseTraceZip(file);
        const page = await newWindow(sharedApp);
        pages.push(page);
        await page.evaluate(traceRendererSource() + ';globalThis.renderTrace = createTraceRenderer(document, {}).render; void 0');
        await page.evaluate(payload => globalThis.renderTrace(payload), {
          traceData, result:{steps:traceData.actions.map(actionStep)},
        });
        const actionTitles = page.locator('.action-row > span');
        return {
          actionTitles,
          async snapshotFrame(action) {
            await actionTitles.filter({hasText:action}).click();
            return page.frameLocator('iframe.snapshot-visible');
          },
        };
      });
    } finally {
      for (const page of pages) await page.close().catch(() => {});
    }
  },
};
