// DOM and request invariants of the inline UI mode page, without the inline
// runner: the page's endpoints are answered by the test.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from '../bench/node_modules/playwright-core/index.mjs';
import { uiArguments, uiHTML } from './reference-ui-page.mjs';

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
    stdout:[{text:'\u001b[31mRED\u001b[0m\n'}], stderr:[{buffer:Buffer.from('bytes\n').toString('base64')}]};
  const list = report([project('')], [['one', ['']]]);
  const done = report([project('')], [['one', ['']]], () => [result]);
  const {page, trace} = await open(t, {list, progress:() => ({report:done, output:'<img src=x>\n'}),
    sources:{'a.test.ts':'console.log(1)'}});
  assert.equal(await trace.getByText('Console').count(), 1);
  await trace.getByRole('tab', {name:'Console'}).click();
  await page.getByTitle('Run all').click();
  await until(() => status(page), '1/1 (100%) — 1 passed');
  await page.getByText('one', {exact:true}).click();
  assert.deepEqual(await trace.locator('.console-tab .console-line-message').allTextContents(), ['RED', 'bytes']);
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
