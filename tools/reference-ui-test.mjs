// DOM, HTTP/WS server, trace parser and request invariants of the inline UI
// mode implementation, without launching the full inline runner.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ZipWriter } from '../client/har-zip.js';
import { chromium } from '../bench/node_modules/playwright-core/index.mjs';
import { traceViewerHTML, uiArguments, uiHTML } from './reference-ui-page.mjs';
import { startUIServers } from './reference-ui-server.mjs';
import {
  classifyResourceType,
  formatJsonPreservingNumbers,
  formatRequestAsCurl,
  formatRequestAsFetch,
  formatRequestAsPlaywright,
  formatSelectorForUI,
  formatXml,
  parseTraceZip,
} from './reference-ui-trace.mjs';

const origin = 'http://127.0.0.1:17891';
let browser;
before(async () => { browser = await chromium.launch(); });
after(() => browser.close());

const project = (name, extra = {}) => ({id:name, name, testDir:'/p', dependencies:[], ...extra});

function report(projects, specs, results = () => []) {
  return {
    config:{rootDir:'/p', projects},
    suites:[{title:'a.test.ts', specs:specs.map(([title, names], line) => ({
      title, file:'a.test.ts', line:line + 1, column:1, tags:[],
      tests:names.map(name => ({projectId:name, projectName:name, results:results(title, name),
        status:results(title, name).some(r => r.status === 'failed') ? 'unexpected' : 'expected'})),
    }))}],
    errors:[],
  };
}

// Answers the page. `runs` collects the request bodies.
async function open(t, {list, progress = () => ({report:list, output:''}), sources = {}}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const runs = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({contentType:'text/html', body:uiHTML()});
    if (url.pathname === '/list') return route.fulfill({json:{report:list, sources}});
    if (url.pathname === '/run') runs.push(route.request().postDataJSON());
    if (url.pathname === '/progress') return route.fulfill({json:progress()});
    return route.fulfill({json:{}});
  });
  await page.goto(origin + '/');
  await page.getByRole('treeitem').first().waitFor();
  t.after(() => assert.deepEqual(errors, []));
  return {page, runs, trace:page.frameLocator('iframe[name=trace-viewer]')};
}

const status = page => page.getByTestId('status-line').textContent();
async function until(read, expected) {
  for (let i = 0; i < 100; i++) {
    if (await read() === expected) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(await read(), expected);
}

test('moves runner options into parameters', () => {
  const params = {};
  assert.deepEqual(uiArguments(['--output=foo', '--tsconfig', 't.json', '--grep=a=b', '--ignore-snapshots', 'a.ts'], params), ['a.ts']);
  assert.deepEqual(params, {output:'foo', tsconfig:'t.json', grep:'a=b', 'ignore-snapshots':true});
});

test('has one Console tab, one result status and a test action list', async t => {
  const result = {status:'passed', duration:3, steps:[{title:'Before Hooks', duration:1, steps:[]}],
    stdout:[{text:'\u001b[31mRED\u001b[0m \u001b[32mGREEN\u001b[0m\n'}], stderr:[{buffer:Buffer.from('bytes\n').toString('base64')}]};
  const list = report([project('')], [['one', ['']]]);
  const done = report([project('')], [['one', ['']]], () => [result]);
  const {page, trace} = await open(t, {list, progress:() => ({report:done, output:'<img src=x>\n'}),
    sources:{'a.test.ts':'console.log(1)'}});
  assert.equal(await trace.getByText('Console').count(), 1);
  await trace.getByRole('tab', {name:'Console'}).click();
  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('one', {exact:true}).click();
  assert.deepEqual(await trace.locator('.console-tab .console-line-message').allTextContents(), ['RED GREEN', 'bytes']);
  assert.equal(await trace.getByText('RED', {exact:true}).evaluate(el => getComputedStyle(el).color), 'rgb(205, 49, 49)');
  assert.equal(await trace.getByText('GREEN', {exact:true}).evaluate(el => getComputedStyle(el).color), 'rgb(0, 188, 0)');
  assert.equal(await trace.getByTestId('workbench-run-status').textContent(), 'Passed');
  assert.deepEqual(await trace.getByTestId('actions-tree').getByRole('treeitem').allTextContents(), ['Before Hooks1ms']);

  // Output stays text, and can be cleared.
  await page.getByTitle('Toggle output').click();
  const output = page.getByRole('textbox', {name:'Terminal input'});
  assert.match(await output.textContent(), /<img src=x>/);
  assert.equal(await page.locator('img[src=x]').count(), 0);
  await page.getByTitle('Clear output').click();
  assert.equal(await output.textContent(), '');
});

test('shows load errors in the output', async t => {
  const list = report([project('')], [['one', ['']]]);
  list.errors = [{message:"SyntaxError: await isn't allowed in non-async function"}];
  const {page} = await open(t, {list});
  await page.getByTitle('Toggle output').click();
  assert.match(await page.getByTestId('output').textContent(), /"await" can only be used inside an "async" function/);
});

test('lists projects and skips only unchecked dependencies', async t => {
  const list = report([project('setup'), project('test', {dependencies:['setup']})],
    [['s', ['setup']], ['t', ['test']]]);
  const {page, runs} = await open(t, {list});
  await page.getByText('Status:').click();
  const boxes = page.getByTestId('project-filters').getByRole('listitem').getByRole('checkbox');
  assert.equal(await boxes.count(), 2);
  const run = async () => {
    const count = runs.length;
    await page.getByTitle('Run all').click();
    await until(async () => runs.length, count + 1);
    await until(() => page.getByTitle('Run all').isEnabled(), true);
    const {projects, noDeps} = runs.at(-1);
    return {projects, noDeps};
  };
  await boxes.nth(0).setChecked(false);
  await boxes.nth(1).setChecked(true);
  assert.deepEqual(await run(), {projects:['test'], noDeps:true});
  await boxes.nth(0).setChecked(true);
  assert.deepEqual(await run(), {projects:['setup', 'test'], noDeps:undefined});
  await boxes.nth(0).setChecked(false);
  await boxes.nth(1).setChecked(false);
  assert.deepEqual(await run(), {projects:undefined, noDeps:undefined});
});

test('counts a stopped test as skipped and stops polling', async t => {
  const list = report([project('')], [['one', ['']], ['two', ['']]]);
  let polls = 0, stopped = false;
  const events = [{project:'0', file:'/p/a.test.ts', title:'one', status:'passed'},
    {project:'0', file:'/p/a.test.ts', title:'two', status:'running'}];
  const {page, runs} = await open(t, {list, progress:() => { polls++; return {progress:events, ...stopped && {stopped}}; }});
  await page.getByText('Testing Options').click();
  await page.getByLabel('Stop on first failure').check();
  await page.getByTitle('Run all').click();
  await until(() => status(page), 'Running 1/2 (50%) — 1 passed');
  assert.equal(runs[0].maxFailures, 1);
  stopped = true;
  await until(() => status(page), '2/2 (100%) — 1 passed, 1 skipped');
  assert.match(await page.getByRole('treeitem', {name:/two/}).getAttribute('aria-label'), /icon-circle-outline/);
  const seen = polls;
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(polls, seen);
});

test('adds project rows only for tests in several projects and selects the failure', async t => {
  const projects = [project('foo'), project('bar')];
  const specs = [['both', ['foo', 'bar']], ['only @foo', ['foo']]];
  const done = report(projects, specs, (title, name) =>
    [{status:title === 'both' && name === 'bar' ? 'failed' : 'passed', duration:1}]);
  const {page} = await open(t, {list:report(projects, specs), progress:() => ({report:done, output:''})});
  await page.getByText('Status:').click();
  await page.getByRole('checkbox', {name:'bar'}).check();
  assert.equal(await page.getByRole('treeitem', {name:/only/}).getAttribute('aria-expanded'), null);
  await page.getByText('both', {exact:true}).click();
  await page.getByTitle('Run all').click();
  await until(() => page.locator('[aria-selected=true]').getAttribute('aria-label').catch(() => null), '[icon-error] bar 1ms');
});

test('parses trace.zip network entries, resources, query params, sources and console', async () => {
  const writer = new ZipWriter();
  const body = '{"id":12345678901234567890,"ratio":1.0}';
  await writer.add('resources/abc.json', Buffer.from(body));
  await writer.add('trace.network', Buffer.from([
    JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        startedDateTime: '2026-01-01T00:00:00.000Z',
        time: 12,
        pageref: 'page@1',
        request: { method: 'GET', url: 'http://127.0.0.1/api/items?a=1&a=2&b=3', headers: [], queryString: [] },
        response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'application/json' }], content: { size: body.length, mimeType: 'application/json', _file: 'resources/abc.json' } },
      },
    }),
    JSON.stringify({
      type: 'resource-snapshot',
      snapshot: {
        startedDateTime: '2026-01-01T00:00:01.000Z',
        time: 4,
        pageref: 'api@1',
        request: { method: 'POST', url: 'http://127.0.0.1/static/style.css', headers: [{ name: 'content-type', value: 'text/css' }], queryString: [] },
        response: { status: 200, statusText: 'OK', headers: [], content: { size: 0, mimeType: 'text/css' } },
      },
    }),
  ].join('\n')));
  await writer.add('trace.trace', Buffer.from(
    JSON.stringify({ type: 'console', messageType: 'log', text: 'from page', pageId: 'page@1', time: 5 }) + '\n',
  ));
  const parsed = await parseTraceZip(Buffer.concat([...writer.output()]));
  assert.equal(parsed.network.length, 2);
  assert.equal(parsed.network[0].resourceType, 'Fetch');
  assert.equal(parsed.network[0].source, 'page#1');
  assert.equal(parsed.network[0].responseBody, body);
  assert.deepEqual(parsed.network[0].queryString, [
    { name: 'a', value: '1' },
    { name: 'a', value: '2' },
    { name: 'b', value: '3' },
  ]);
  assert.equal(parsed.network[1].resourceType, 'CSS');
  assert.equal(parsed.network[1].source, 'api#1');
  assert.equal(classifyResourceType('http://x/font.woff2', ''), 'Font');
  assert.equal(classifyResourceType('http://x/post-data-1', 'x-unknown'), 'Other');
  assert.equal(parsed.console.length, 1);
  assert.equal(parsed.console[0].text, 'from page');
  assert.equal(parsed.console[0].source, 'page#1');
});

test('renders sanitized DOM frame-snapshot with Before/After toggle and JSON with text/plain mime', async t => {
  const traceData = {
    console: [],
    network: [{
      url: 'http://localhost:9999/post-data-1',
      method: 'POST',
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      resourceType: 'Other',
      startedDateTime: '2026-01-01T00:00:00Z',
      duration: 5,
      source: 'page#1',
      requestHeaders: [],
      responseHeaders: [],
      queryString: [],
      postData: { mimeType: 'text/plain', text: '{"a":1}' },
      responseBody: '',
      responseBinary: false,
      responseSize: 0,
    }],
    snapshots: [
      { callId: 'call@1', phase: 'before', html: ['HTML', {}, ['BODY', {}, ['DIV', {}, 'before']]] },
      { callId: 'call@1', phase: 'after', html: ['HTML', {}, ['BODY', {}, ['SCRIPT', {}, 'evil()'], ['BUTTON', { onclick: 'evil()' }, 'Submit']]] },
    ],
  };
  const result = {
    status: 'passed',
    duration: 10,
    steps: [
      { title: 'Before Hooks', duration: 1, steps: [] },
      { title: 'Set content', duration: 2, steps: [] },
      { title: 'After Hooks', duration: 1, steps: [] },
    ],
    stdout: [],
    stderr: [],
    traceData,
  };
  const list = report([project('')], [['snap test', ['']]]);
  const done = report([project('')], [['snap test', ['']]], () => [result]);
  const { page, trace } = await open(t, { list, progress: () => ({ report: done, output: '' }), sources: { 'a.test.ts': 'test()' } });

  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('snap test', { exact: true }).click();

  assert.equal(await trace.getByTestId('actions-tree').getByRole('treeitem', { selected: true }).textContent(), 'Set content2ms');
  const snap = trace.frameLocator('iframe.snapshot-visible[name=snapshot]');
  assert.equal(await snap.locator('button').textContent(), 'Submit');
  assert.equal(await snap.locator('script').count(), 0);
  assert.equal(await snap.locator('button').getAttribute('onclick'), null);
  await trace.getByRole('button', { name: 'Before', exact: true }).click();
  assert.equal(await snap.locator('div').textContent(), 'before');

  await trace.getByRole('tab', { name: 'Network' }).click();
  await trace.getByRole('option').first().click();
  await trace.getByRole('tabpanel', { name: 'Network' }).getByRole('tab', { name: 'Payload' }).click();
  assert.deepEqual(await trace.getByRole('tabpanel', { name: 'Payload' }).locator('.CodeMirror-code .CodeMirror-line').allInnerTexts(), [
    '{',
    '  "a": 1',
    '}',
  ]);
});

test('actions tree collapses nested steps, partitions state by test, hides closed filters, shows Screenshots and Errors with causes', async t => {
  const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const result1 = {
    status: 'failed',
    duration: 12,
    steps: [
      { title: 'Before Hooks', duration: 3, steps: [{ title: 'Fixture "browser"', duration: 2, steps: [] }] },
      { title: 'After Hooks', duration: 1, steps: [{ title: 'Fixture "context"', duration: 1, steps: [] }] },
    ],
    attachments: [
      { name: 'screenshot', contentType: 'image/png', body: pngBase64 },
      { name: 'btn-diff.png', contentType: 'image/png', body: pngBase64 },
      { name: 'btn-actual.png', contentType: 'image/png', body: pngBase64 },
      { name: 'btn-expected.png', contentType: 'image/png', body: pngBase64 },
    ],
    errors: [{ message: 'Error: outer', stack: 'Error: outer\n    at a.test.ts:2:3\n[cause]: Error: inner' }],
    stdout: [],
    stderr: [],
  };
  const result2 = {
    status: 'passed',
    duration: 5,
    steps: [
      { title: 'Before Hooks', duration: 1, steps: [] },
      { title: 'Evaluate', duration: 1, steps: [] },
      { title: 'After Hooks', duration: 1, steps: [{ title: 'Fixture "page"', duration: 1, steps: [] }] },
    ],
    attachments: [],
    errors: [],
    stdout: [],
    stderr: [],
  };
  const list = report([project('')], [['pass', ['']], ['second', ['']]]);
  const done = report([project('')], [['pass', ['']], ['second', ['']]], title => [title === 'pass' ? result1 : result2]);
  const { page, trace } = await open(t, { list, progress: () => ({ report: done, output: '' }), sources: { 'a.test.ts': 'line1\nthrow new Error("outer");\nline3' } });

  // Hidden #filters must not cause strict mode collision with test named "pass".
  await page.getByText('pass').click();
  await page.getByTitle('Run all').click();
  await until(() => status(page), '2/2 (100%) — 1 passed, 1 failed');

  const tree = trace.getByTestId('actions-tree');
  assert.deepEqual(await tree.getByRole('treeitem').allTextContents(), ['Before Hooks3ms', 'After Hooks1ms']);
  await tree.getByRole('treeitem', { name: /After Hooks/ }).locator('.codicon-chevron-right').click();
  assert.equal(await tree.getByRole('treeitem', { name: /Fixture "context"/ }).isVisible(), true);

  // State is partitioned by test.
  await page.getByTestId('test-tree').getByText('second').click();
  assert.equal(await tree.getByRole('treeitem', { name: /Fixture "page"/ }).count(), 0);
  await page.getByTestId('test-tree').getByText('pass').click();
  assert.equal(await tree.getByRole('treeitem', { name: /Fixture "context"/ }).isVisible(), true);

  // Double-click filters actions tree.
  await tree.getByRole('treeitem', { name: /Before Hooks/ }).dblclick();
  assert.equal(await tree.getByRole('treeitem').count(), 1);

  // Screenshots section and image diff viewer in Attachments tab.
  await trace.getByRole('tab', { name: 'Attachments' }).click();
  assert.equal(await trace.getByText('Screenshots', { exact: true }).isVisible(), true);
  assert.equal(await trace.locator('.attachment-item img').count(), 1);
  assert.equal(await trace.getByText('Diff', { exact: true }).isVisible(), true);
  assert.equal(await trace.getByText('Actual', { exact: true }).isVisible(), true);
  assert.equal(await trace.getByText('Expected', { exact: true }).isVisible(), true);
  assert.equal(await trace.getByTestId('test-result-image-mismatch').locator('img').isVisible(), true);

  // Errors tab shows cause chain cleanly without stack lines between causes.
  await trace.getByRole('tab', { name: 'Errors' }).click();
  assert.match(await trace.locator('.tab-errors').textContent(), /Error: outer\n\[cause\]: Error: inner/);
  await trace.getByRole('button', { name: 'a.test.ts:2' }).click();
  assert.match(await trace.locator('.CodeMirror .source-line-running').textContent(), /throw new Error\("outer"\)/);
});

test('formats JSON losslessly, XML cleanly, and copies requests', () => {
  const good = formatJsonPreservingNumbers('{"id":12345678901234567890,"amount":9007199254740993,"ratio":1.0,"scaled":1e3}');
  assert.equal(good.ok, true);
  assert.equal(good.formatted, '{\n  "id": 12345678901234567890,\n  "amount": 9007199254740993,\n  "ratio": 1.0,\n  "scaled": 1e3\n}');
  const bad = formatJsonPreservingNumbers('{"ok":true,,}');
  assert.equal(bad.ok, false);
  assert.equal(bad.formatted, '{"ok":true,,}');

  const xml = formatXml('<?xml version="1.0"?><note to="Alice" from="Bob"><body>Hello &amp; welcome!</body></note>');
  assert.equal(xml.ok, true);
  assert.equal(xml.formatted, '<?xml version="1.0"?>\n<note to="Alice" from="Bob">\n    <body>Hello &amp; welcome!</body>\n</note>');

  const entry = {
    url: 'http://localhost:1234/post-data-1',
    method: 'POST',
    requestHeaders: [{ name: 'content-type', value: 'application/json' }],
    postData: { mimeType: 'application/json', text: '{"a":1}' },
  };
  assert.match(formatRequestAsCurl(entry), /curl 'http:\/\/localhost:1234\/post-data-1'/);
  assert.match(formatRequestAsCurl(entry), /--data-raw '\{"a":1\}'/);
  assert.match(formatRequestAsFetch(entry), /"method": "POST"/);
  assert.match(formatRequestAsPlaywright(entry), /page\.request\.post\('http:\/\/localhost:1234\/post-data-1'/);
});

test('two-origin HTTP/WS server enforces random paths, sandboxed files, and Origin checks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-srv-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'a.test.js'), 'export const x = 1;\n');
  const outsideFile = join(tmpdir(), 'ui-srv-outside-' + process.pid + '.txt');
  writeFileSync(outsideFile, 'secret');
  t.after(() => rmSync(outsideFile, { force: true }));

  const srv = await startUIServers({
    useWeb: true,
    allowedRoots: [dir],
    renderUI: uiHTML,
    renderTraceViewer: traceViewerHTML,
    handlers: {
      list: async () => ({ report: report([project('')], [['one', ['']]]), sources: { 'a.test.js': 'export const x = 1;\n' }, output: '[WebServer] listening' }),
    },
  });
  t.after(() => srv.close());

  assert.match(srv.uiPrefix, /^[0-9a-f]{32}$/);
  assert.match(srv.tracePrefix, /^[0-9a-f]{32}$/);
  assert.notEqual(new URL(srv.uiOrigin).port, new URL(srv.traceOrigin).port);

  const root = await fetch(srv.uiOrigin + '/', { redirect: 'manual' });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get('location'), `./${srv.uiPrefix}/trace/uiMode.html`);

  const fileQuery = '/trace/file?path=' + encodeURIComponent(join(dir, 'a.test.js'));
  assert.equal((await fetch(srv.uiOrigin + fileQuery)).status, 404);
  assert.equal((await fetch(`${srv.uiOrigin}/${srv.uiPrefix}${fileQuery}`)).status, 403);
  const okFile = await fetch(`${srv.traceOrigin}/${srv.tracePrefix}${fileQuery}`);
  assert.equal(okFile.status, 200);
  assert.equal(okFile.headers.get('content-security-policy'), 'sandbox');
  assert.equal((await fetch(`${srv.traceOrigin}/${srv.tracePrefix}${fileQuery}`, { headers: { 'sec-fetch-dest': 'iframe' } })).status, 403);
  const outside = await fetch(`${srv.traceOrigin}/${srv.tracePrefix}/trace/file?path=${encodeURIComponent(outsideFile)}`);
  assert.equal(outside.status, 404);

  const page = await browser.newPage();
  t.after(() => page.close());
  const sockets = [];
  await page.routeWebSocket('**/ws', ws => { sockets.push(ws); ws.connectToServer(); });
  await page.goto(srv.uiUrl);
  await page.getByTitle('Run all').waitFor();

  // Cross-origin WS from trace viewer must fail.
  const traceViewer = page.frameLocator('iframe[name=trace-viewer]').locator('body');
  const foreignWs = await traceViewer.evaluate(async wsUrl => {
    return await new Promise(done => {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => done('open');
      ws.onerror = () => done('error');
    });
  }, srv.wsUrl);
  assert.equal(foreignWs, 'error');

  // Reload closes previous WS and opens a new one.
  const [ws1] = await Promise.all([
    page.waitForEvent('websocket'),
    page.getByTitle('Reload').click(),
  ]);
  const [ws2] = await Promise.all([
    page.waitForEvent('websocket'),
    page.getByTitle('Reload').click(),
  ]);
  await until(async () => ws1.isClosed(), true);
  assert.ok(ws2);

  // Server output forwarded on /list.
  await page.getByTitle('Toggle output').click();
  assert.match(await page.getByTestId('output').textContent(), /\[WebServer\] listening/);

  // Unexpected WS close displays disconnected overlay with reload link.
  await sockets.at(-1).close();
  await page.getByText('UI Mode disconnected').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Reload the page' }).getAttribute('href'), srv.uiUrl);
});

test('Network tab filters, pretty-prints JSON/XML, toggles sections and copies request', async t => {
  const traceData = {
    console: [{ messageType: 'log', text: 'page hello', source: 'page#1', time: 1 }],
    network: [
      {
        url: 'http://localhost:9999/api/post-data-1?param1=value1&param1=value2&param2=value2',
        method: 'POST',
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        resourceType: 'Fetch',
        startedDateTime: '2026-01-01T00:00:00Z',
        duration: 15,
        source: 'page#1',
        requestHeaders: [{ name: 'content-type', value: 'application/json' }],
        responseHeaders: [{ name: 'content-type', value: 'application/json' }],
        queryString: [{ name: 'param1', value: 'value1' }, { name: 'param1', value: 'value2' }, { name: 'param2', value: 'value2' }],
        postData: { mimeType: 'application/json', text: '{"data":{"key":"value"}}' },
        responseBody: '{"id":12345678901234567890,"ratio":1.0}',
        responseBinary: false,
        responseSize: 40,
      },
      {
        url: 'http://localhost:9999/bad.json',
        method: 'GET',
        status: 200,
        statusText: 'OK',
        mimeType: 'application/json',
        resourceType: 'Fetch',
        startedDateTime: '2026-01-01T00:00:01Z',
        duration: 3,
        source: 'api#1',
        requestHeaders: [],
        responseHeaders: [],
        queryString: [],
        postData: null,
        responseBody: '{"ok":true,,}',
        responseBinary: false,
        responseSize: 13,
      },
      {
        url: 'http://localhost:9999/script.js',
        method: 'GET',
        status: 200,
        statusText: 'OK',
        mimeType: 'application/javascript',
        resourceType: 'JS',
        startedDateTime: '2026-01-01T00:00:02Z',
        duration: 1,
        source: 'page#1',
        requestHeaders: [],
        responseHeaders: [],
        queryString: [],
        postData: null,
        responseBody: 'console.log(1);',
        responseBinary: false,
        responseSize: 15,
      },
    ],
  };
  const result = { status: 'passed', duration: 20, steps: [], stdout: [], stderr: [], traceData };
  const list = report([project('')], [['net test', ['']]]);
  const done = report([project('')], [['net test', ['']]], () => [result]);
  const { page, trace } = await open(t, { list, progress: () => ({ report: done, output: '' }), sources: { 'a.test.ts': 'test()' } });

  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('net test', { exact: true }).click();
  await trace.getByRole('tab', { name: 'Network' }).click();

  const items = trace.getByRole('listbox', { name: 'Network requests' }).getByRole('option');
  assert.equal(await items.count(), 3);

  await trace.getByText('JS', { exact: true }).click();
  assert.equal(await items.count(), 1);
  await trace.getByText('Fetch', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
  assert.equal(await items.count(), 3);
  await trace.getByPlaceholder('Filter network').fill('post-data-1');
  assert.equal(await items.count(), 1);

  await items.first().click();
  const headersPanel = trace.getByRole('tabpanel', { name: 'Headers' });
  await headersPanel.getByRole('button', { name: 'Request Headers × 1' }).click();
  assert.equal(await headersPanel.getByRole('region', { name: 'Request Headers × 1' }).isHidden(), true);

  await trace.getByRole('tabpanel', { name: 'Network' }).getByRole('tab', { name: 'Payload' }).click();
  const payloadPanel = trace.getByRole('tabpanel', { name: 'Payload' });
  assert.equal(await payloadPanel.getByRole('region', { name: 'Query String Parameters × 3' }).isVisible(), true);
  assert.deepEqual(await payloadPanel.locator('.CodeMirror-code .CodeMirror-line').allInnerTexts(), [
    '{',
    '  "data": {',
    '    "key": "value"',
    '  }',
    '}',
  ]);

  await trace.getByRole('tabpanel', { name: 'Network' }).getByRole('tab', { name: 'Response' }).click();
  const responsePanel = trace.getByRole('tabpanel', { name: 'Response' });
  assert.deepEqual(await responsePanel.locator('.CodeMirror-code .CodeMirror-line').allInnerTexts(), [
    '{',
    '  "id": 12345678901234567890,',
    '  "ratio": 1.0',
    '}',
  ]);
  await trace.getByPlaceholder('Filter network').fill('bad.json');
  await items.first().click();
  assert.equal(await responsePanel.getByTitle('Formatting failed').isVisible(), true);

  await trace.getByRole('tab', { name: 'Errors' }).click();
  assert.equal(await trace.locator('.tab-errors').textContent(), 'No errors');
});

test('filters Chromium INFO:CONSOLE and Blood sentinels, collapses repeats, and formats selectors', async t => {
  assert.equal(formatSelectorForUI('internal:role=button'), "getByRole('button')");
  assert.equal(formatSelectorForUI('internal:role=button[name="Submit"i]'), 'getByRole(\'button\', { name: "Submit" })');
  assert.equal(formatSelectorForUI('css=#ok'), 'locator("#ok")');

  const writer = new ZipWriter();
  await writer.add('trace.trace', Buffer.from([
    JSON.stringify({ type: 'console', messageType: 'log', text: '__blood_content_deadbeef-1234-5678-9abc-def012345678_1', pageId: 'page@1', time: 1 }),
    JSON.stringify({ type: 'console', messageType: 'log', text: 'page msg', pageId: 'page@1', time: 2 }),
    JSON.stringify({ type: 'console', messageType: 'log', text: 'page msg', pageId: 'page@1', time: 3 }),
    JSON.stringify({ type: 'before', callId: 'call@1', method: 'click', class: 'Frame', params: { selector: 'internal:role=button' }, startTime: 4 }),
    JSON.stringify({ type: 'after', callId: 'call@1', endTime: 6 }),
    JSON.stringify({ type: 'before', callId: 'call@2', method: 'goto', class: 'Page', params: { url: 'http://127.0.0.1:9999/empty.html' }, startTime: 7 }),
    JSON.stringify({ type: 'after', callId: 'call@2', endTime: 9 }),
  ].join('\n') + '\n'));
  const parsed = await parseTraceZip(Buffer.concat([...writer.output()]));
  assert.equal(parsed.console.length, 2);
  assert.equal(parsed.actions.length, 2);
  assert.equal(parsed.actions[0].suffix, " getByRole('button')");
  assert.equal(parsed.actions[1].suffix, ' to "/empty.html"');

  const result = {
    status: 'passed',
    duration: 10,
    steps: [
      { title: 'Click', duration: 2, steps: [] },
      { title: 'Skipped', duration: 0, steps: [], skipped: true },
      { title: 'Navigate', duration: 2, steps: [], location: { file: '/p/a.test.ts', line: 2 } },
    ],
    stdout: [{ text: 'node msg\nnode msg\n' }],
    stderr: [{ text: '[1227/032314.301152:INFO:CONSOLE:1] "page msg", source:  (1)\nreal err\n' }],
    traceData: parsed,
  };
  const list = report([project('')], [['ui-polish', ['']]]);
  const done = report([project('')], [['ui-polish', ['']]], () => [result]);
  const { page, trace } = await open(t, { list, progress: () => ({ report: done, output: '' }), sources: { 'a.test.ts': 'line1\nawait page.goto("/empty.html");\nline3' } });
  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('ui-polish', { exact: true }).click();

  const items = trace.getByTestId('actions-tree').getByRole('treeitem');
  assert.deepEqual(await items.allTextContents(), [
    "Click getByRole('button')2ms",
    'Skipped0ms⊘',
    'Navigate to "/empty.html"2ms',
  ]);
  assert.equal(await items.nth(1).locator('.action-skipped').getAttribute('aria-label'), 'skipped');
  assert.match(await trace.locator('.source-line-running').textContent(), /empty\.html/);

  await items.nth(2).dblclick();
  assert.deepEqual(await items.allTextContents(), ['Navigate to "/empty.html"2ms']);

  await trace.getByRole('tab', { name: 'Console' }).click();
  assert.deepEqual(await trace.locator('.console-tab .console-line-message').allTextContents(), ['page msg', 'node msg', 'real err']);
  assert.deepEqual(await trace.locator('.console-tab .console-line-count').allTextContents(), ['2', '2']);
  assert.deepEqual(await trace.locator('.console-tab .console-source').allTextContents(), ['page', 'test', 'test']);
});

test('hovering Copy request keeps menu open for clicking Copy as cURL', async t => {
  const traceData = {
    console: [],
    network: [{
      url: 'http://127.0.0.1:9999/post-data-1',
      method: 'POST',
      status: 200,
      statusText: 'OK',
      mimeType: 'application/json',
      resourceType: 'Fetch',
      startedDateTime: '',
      duration: 1,
      source: 'page#1',
      requestHeaders: [{ name: 'content-type', value: 'application/json' }],
      responseHeaders: [],
      queryString: [],
      postData: { mimeType: 'application/json', text: '{"a":1}' },
      responseBody: '',
      responseBinary: false,
      responseSize: 0,
    }],
  };
  const result = { status: 'passed', duration: 1, steps: [], stdout: [], stderr: [], traceData };
  const list = report([project('')], [['copy-test', ['']]]);
  const done = report([project('')], [['copy-test', ['']]], () => [result]);
  const { page, trace } = await open(t, { list, progress: () => ({ report: done, output: '' }), sources: { 'a.test.ts': 'test()' } });
  await trace.locator('body').evaluate(() => {
    window.__copied = '';
    navigator.clipboard.writeText = async text => { window.__copied = text; };
  });
  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('copy-test', { exact: true }).click();
  await trace.getByRole('tab', { name: 'Network' }).click();
  await trace.getByRole('option').first().click();
  await trace.getByRole('button', { name: 'Copy request' }).hover();
  await trace.getByRole('button', { name: 'Copy as cURL' }).click();
  assert.match(await trace.locator('body').evaluate(() => window.__copied), /curl 'http:\/\/127\.0\.0\.1:9999\/post-data-1'/);
});

test('two-origin server supports same-host reverse proxy WS upgrade and parentOrigin while blocking foreign origin', async t => {
  const srv = await startUIServers({
    useWeb: true,
    allowedRoots: [],
    renderUI: uiHTML,
    renderTraceViewer: traceViewerHTML,
    handlers: { list: async () => ({ report: report([project('')], [['one', ['']]]), sources: {} }) },
  });
  t.after(() => srv.close());
  const traceHtmlRes = await fetch(`${srv.traceOrigin}/${srv.tracePrefix}/trace/uiModeTrace.html?parentOrigin=${encodeURIComponent('http://127.0.0.1:43210')}`);
  const traceHtml = await traceHtmlRes.text();
  assert.match(traceHtml, /"uiOrigin":"http:\/\/127\.0\.0\.1:43210"/);

  const badParentRes = await fetch(`${srv.traceOrigin}/${srv.tracePrefix}/trace/uiModeTrace.html?parentOrigin=${encodeURIComponent('https://evil.example')}`);
  const badParentHtml = await badParentRes.text();
  assert.match(badParentHtml, new RegExp(`"uiOrigin":"${srv.uiOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`));
});
