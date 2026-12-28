// Local checks of the preprocess helper. No upstream checkout or browser required.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPreprocess } from './reference-inline-preprocess.mjs';

const file = fileURLToPath(import.meta.url);

function suite(title, type, parent, declaredMode) {
  const value = {title, type, parent, declaredMode, suites:[], tests:[],
    allTests:() => [...value.tests, ...value.suites.flatMap(child => child.allTests())]};
  parent?.suites.push(value);
  return value;
}
function add(parent, title) {
  const value = {title, parent, annotations:[], expectedStatus:'passed'};
  parent.tests.push(value);
  return value;
}
function tree() {
  const root = suite('', 'root');
  const setup = suite('setup', 'project', root);
  const main = suite('main', 'project', root, 'parallel');
  const group = suite('group', 'describe', main, 'serial');
  return {root, setup, main, group, dep:add(setup, 'dep'), one:add(group, 'one'), two:add(main, 'two')};
}
const run = (value, ...hooks) => runPreprocess({config:{}, root:value.root, readOnly:new Set([value.setup]),
  reporters:hooks.map(preprocess => ({instance:{preprocess}, file}))});

test('changes accumulate across reporters and skip beats fail', async () => {
  const value = tree();
  let seen;
  await run(value,
    ({testRun}) => { testRun.fail(value.one, 'first'); testRun.exclude(value.two); },
    ({suite, testRun}) => { seen = suite.allTests().map(t => t.title); testRun.skip(value.group, 'second'); });
  assert.deepEqual(seen, ['dep', 'one']);
  assert.equal(value.one.expectedStatus, 'skipped');
  assert.deepEqual(value.one.annotations.map(a => a.type), ['serial', 'fail', 'skip']);
  assert.equal(value.one.annotations[1].location.file, file);
});

test('modes are inherited', async () => {
  const value = tree();
  await run(value, ({testRun}) => {
    assert.deepEqual([value.root, value.main, value.group].map(testRun.mode), ['default', 'parallel', 'serial']);
  });
});

test('root, dependencies and late calls are rejected', async () => {
  const value = tree();
  let saved;
  await run(value, ({testRun}) => {
    saved = testRun;
    assert.throws(() => testRun.exclude(value.root), /cannot be called on the root suite/);
    assert.throws(() => testRun.skip(value.dep), /setup or teardown project test;/);
    assert.throws(() => testRun.exclude(value.setup), /setup or teardown project;/);
    testRun.skip(value.root);
  });
  assert.equal(value.dep.expectedStatus, 'passed');
  assert.throws(() => saved.skip(value.one), /can only be called from Reporter\.preprocess/);
});

test('only one reporter may take over sharding', async () => {
  const take = ({testRun}) => testRun.skipSharding();
  assert.deepEqual(await run(tree(), take), {skipSharding:true});
  await assert.rejects(run(tree(), take, take), /Multiple reporters called 'skipSharding'/);
});
