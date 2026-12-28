import type {
  APIRequestTracing, BrowserContext, ConsoleMessage, Disposable, Page, Request, Tracing, TracingDisposable,
  TracingGroupOptions, TracingLocation, TracingSnapshotsOptions, TracingStartChunkOptions,
  TracingStartHarOptions, TracingStartOptions, TracingStopOptions, Worker,
} from '../index.js';

export async function checkContext(context: BrowserContext, request: Request, message: ConsoleMessage) {
  const pages: Page[] = context.backgroundPages();
  const workers: Worker[] = context.serviceWorkers();
  const owner = request.serviceWorker();
  owner?.url();
  const source: Page | null = message.page();
  context.on('backgroundpage', page => pages.push(page));
  context.once('serviceworker', worker => workers.push(worker));
  context.off('serviceworker', (worker: Worker) => worker.url());
  const worker: Worker = await context.waitForEvent('serviceworker', {
    predicate: async w => w.url().endsWith('/sw.js'), timeout: 100,
  });
  const background: Page = await context.waitForEvent('backgroundpage', page => page.isClosed());
  // @ts-expect-error A service worker is not a Page.
  context.on('serviceworker', (page: Page) => page.title());
  // @ts-expect-error The event name is lowercase.
  context.on('backgroundPage', () => {});
  const apiTracing: APIRequestTracing = context.request.tracing;
  await apiTracing.start({snapshots:true});
  await apiTracing.stop({path:'requests.zip'});
  // @ts-expect-error Request traces cannot capture a browser screen.
  await apiTracing.start({screenshots:true});
  const tracing: Tracing = context.tracing;
  const snapshots: TracingSnapshotsOptions = {dom: true, aria: true, screen: false};
  const start: TracingStartOptions = {snapshots, screenshots: true, live: false, sources: true};
  const handle: Disposable = await tracing.start(start);
  const location: TracingLocation = {file: 'fixture.ts', line: 1};
  const group: TracingGroupOptions = {location};
  const scope: TracingDisposable = await tracing.group('step', group);
  await scope.dispose();
  const chunk: TracingStartChunkOptions = {title: 'chunk'};
  await tracing.startChunk(chunk);
  const stop: TracingStopOptions = {path: 'chunk.zip'};
  await tracing.stopChunk(stop);
  await handle.dispose();
  const har: TracingStartHarOptions = {content: 'embed', mode: 'minimal', urlFilter: /local/};
  await tracing.startHar('traffic.har', har);
  await tracing.stopHar();
  // @ts-expect-error Snapshot switches must be booleans.
  await tracing.start({snapshots: {dom: 'yes'}});
  return {worker, background, owner, source};
}
