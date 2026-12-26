import { strict as assert } from 'node:assert';
import { analyze } from './spec-gaps.mjs';

const items = {};
const sources = {};
function spec(path, text, status = 'unverified') {
  items['spec:' + path] = {source: 'tests/' + path, status};
  sources['tests/' + path] = text;
}
spec('page/checked.spec.ts', "import { test } from './fixtures'; test('a', ({ page }) => {});", 'checked-with-upstream-exceptions');
spec('page/a.spec.ts', "import { test } from './fixtures'; import type { A } from 'types'; import {type B} from 'more'; it('b', ({ page: alias }) => {}); throw Error('never execute');");
spec('page/b.spec.ts', "import { test } from './fixtures'; test.beforeEach(({ clock }) => {}); test('a', ({clock}) => {});");
spec('other/c.spec.js', "import { test } from './fixtures'; import fs from 'node:fs'; test('b', ({ clock: c }) => {});");
spec('other/d.spec.ts', "import { test } from './fixtures'; test('c', ({ page }) => {});", 'partial');
items['api.method:Page.click'] = {source: 'not-a-spec'};
const report = analyze(items, path => { assert.ok(path in sources); return sources[path]; });
assert.equal(report.checked, 1);
for (const status of ['checked-with-runner-fixtures', 'checked-with-cli-fixtures', 'checked-with-mcp-fixtures', 'checked-on-chromium']) {
  const item = {'spec:mcp/verified.spec.ts': {source:'tests/mcp/verified.spec.ts', status}};
  assert.equal(analyze(item, () => '').checked, 1);
}
assert.equal(report.remaining, 4);
const page = report.suites.find(x => x.suite === 'page');
assert.deepEqual(page.candidates, ['page/a.spec.ts']);
assert.deepEqual(page.shared, [{key:'fixture clock', count:1}]);
const other = report.suites.find(x => x.suite === 'other');
assert.deepEqual(other.shared, [{key:'import other/fixtures', count:2}, {key:'fixture clock', count:1}]);
assert.equal(other.files.length, 2);
assert.deepEqual(other.candidates, []);
console.log('Spec dependency grouping passed');
