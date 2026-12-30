// What a reporter may change in Reporter.preprocess(), before the run starts.
import { userFrames } from './attempt-report.mjs';

const user = userFrames(path => !path.startsWith(import.meta.dirname) && !path.startsWith('node:'));

function detach(item) {
  const {parent} = item;
  for (const list of [parent._entries, parent.suites, parent.tests]) {
    const index = list.indexOf(item);
    if (index >= 0) list.splice(index, 1);
  }
  if (!parent._entries.length && parent.parent) detach(parent);
}

// Dependencies always run in full. `dependencies` holds their project ids.
export function testRun(root, dependencies) {
  let active = true, sharded = false;
  const check = method => {
    if (!active) throw Error('TestRun.' + method + '() can only be called from Reporter.preprocess().');
  };
  function target(method, item) {
    check(method);
    if (item === root) throw Error('TestRun.' + method + '() cannot be called on the root suite.');
    const suite = item.type === 'test' ? item.parent : item;
    if (dependencies.has(suite.project().id))
      throw Error('TestRun.' + method + '() cannot be called on a setup or teardown project' + (item.type === 'test' ? ' test' : '') + '; these always run in full.');
  }
  const modifier = type => (item, description) => {
    target(type, item);
    const annotation = {type, description, location:user.location()};
    for (const test of item.type === 'test' ? [item] : item.allTests()) {
      test.annotations.push(annotation);
      test._planned.push(annotation);
      if (type !== 'fail') test.expectedStatus = 'skipped';
      else if (test.expectedStatus !== 'skipped') test.expectedStatus = 'failed';
    }
  };
  return {
    close() { active = false; },
    get customShards() { return sharded; },
    api:{
      skip:modifier('skip'), fixme:modifier('fixme'), fail:modifier('fail'),
      exclude(item) { target('exclude', item); detach(item); },
      mode(suite) {
        check('mode');
        for (let current = suite; current; current = current.parent) if (current._mode) return current._mode;
        return 'default';
      },
      skipSharding() {
        check('skipSharding');
        if (sharded) throw Error("Multiple reporters called 'skipSharding'. Only one reporter may handle sharding.");
        sharded = true;
      },
    },
  };
}

// Keep the projects which still have tests of their own, and what they depend on.
export function keepProjects(root, kept) {
  for (const suite of root.suites.slice()) if (!kept.has(suite.project().id)) detach(suite);
}

// Dependencies stay until it is clear who needs them.
export function keepTests(root, kept, dependencies) {
  for (const test of root.allTests()) if (!kept.has(test._spec) && !dependencies.has(test.parent.project().id)) detach(test);
}

// A reporter may change just one repeat of a test.
export function planTest(files, spec, annotations = []) {
  const titles = files[spec.path] ??= Object.create(null);
  const copies = titles[spec.title] ??= Object.create(null);
  copies[spec.repeat ?? 0] = annotations;
}
