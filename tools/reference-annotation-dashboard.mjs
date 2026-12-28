// Run the same annotation UI as the CLI against a fixture-owned page.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { chromium } from '../client/index.js';
import { annotationServer } from '../client/cli/annotation-server.js';
import { exportAnnotations } from '../client/cli/annotations.js';

export async function openAnnotationDashboard(root, title, currentPage) {
  if (process.env.PWTEST_SERVER_REGISTRY !== join(root, 'registry'))
    throw Error('Expected a disposable dashboard registry');
  const editor = annotationServer(root, 'default', async () => {
    const page = currentPage();
    return {title:await page.title(), url:page.url(), png:(await page.screenshot()).toString('base64')};
  });
  const server = createServer((req, res) => {
    if (req.headers.host !== '127.0.0.1:' + server.address().port) return res.writeHead(403).end();
    editor.serve(req, res).catch(() => res.destroy());
  });
  let app;
  async function dispose() {
    server.close();
    server.closeAllConnections();
    await app?.close();
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    app = await chromium.launch();
    const page = await app.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await app.bind(title, {metadata:{dashboardApp:true}});
    return {dispose, async annotate(signal) {
      const collection = await editor.collect('default', signal);
      return collection ? exportAnnotations(collection, false, root) : 'No annotations were submitted';
    }};
  } catch (error) {
    await dispose();
    throw error;
  }
}
