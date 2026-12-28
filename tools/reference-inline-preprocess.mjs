// Reporter.preprocess() semantics over an in-memory suite tree. Run this only
// inside a clean reporter child process: it calls fixture-supplied code.
//
// Suites: {title, type:'root'|'project'|'file'|'describe', parent, suites, tests,
// declaredMode?, allTests()}. Tests: {title, parent, annotations, expectedStatus}.
// Callers list setup and teardown project suites in `readOnly`.

import { fileURLToPath } from 'node:url';

const statuses = {skip:'skipped', fixme:'skipped', fail:'failed'};

function callerLocation(file) {
  for (const line of new Error().stack.split('\n').slice(1)) {
    const match = /(file:\/\/\/.+?|\/.+?):(\d+):(\d+)\)?$/.exec(line.trim());
    if (!match) continue;
    const path = match[1].startsWith('file:') ? fileURLToPath(match[1]) : match[1];
    if (path === file) return {file, line:Number(match[2]), column:Number(match[3])};
  }
}

function addSerialAnnotations(root) {
  for (const test of root.allTests()) {
    let count = test.annotations.filter(annotation => annotation.type === 'serial').length;
    for (let suite = test.parent; suite; suite = suite.parent)
      if (suite.declaredMode === 'serial' && count-- <= 0) test.annotations = [...test.annotations, {type:'serial'}];
  }
}

function mode(suite) {
  for (; suite; suite = suite.parent) if (suite.declaredMode) return suite.declaredMode;
  return 'default';
}

// reporters: [{instance, file}], in configured order. Each one observes the
// changes of those before it. Errors propagate so the caller can abort the run.
export async function runPreprocess({reporters, config, root, readOnly = new Set()}) {
  addSerialAnnotations(root);
  let sharding;

  function testRunFor(reporter) {
    let active = true;
    function check(method, target) {
      const name = 'TestRun.' + method + '()';
      if (!active) throw Error(name + ' can only be called from Reporter.preprocess().');
      if (method === 'exclude' && target === root) throw Error(name + ' cannot be called on the root suite.');
      for (let node = target; node; node = node.parent) {
        if (!readOnly.has(node)) continue;
        throw Error(name + ' cannot be called on a setup or teardown project' +
          (target.allTests ? '' : ' test') + '; these always run in full.');
      }
    }
    // A change to an enclosing suite leaves read-only projects untouched.
    function testsOf(suite) {
      if (readOnly.has(suite)) return [];
      return [...suite.tests, ...suite.suites.flatMap(testsOf)];
    }
    function annotate(type, target, description) {
      check(type, target);
      const location = callerLocation(reporter.file);
      for (const test of target.allTests ? testsOf(target) : [target]) {
        test.annotations = [...test.annotations, {type, description, location}];
        if (test.expectedStatus !== 'skipped') test.expectedStatus = statuses[type];
      }
    }
    const api = {
      skip:(target, description) => annotate('skip', target, description),
      fixme:(target, description) => annotate('fixme', target, description),
      fail:(target, description) => annotate('fail', target, description),
      exclude(target) {
        check('exclude', target);
        const siblings = target.allTests ? target.parent.suites : target.parent.tests;
        const index = siblings.indexOf(target);
        if (index !== -1) siblings.splice(index, 1);
      },
      mode(suite) {
        if (!active) throw Error('TestRun.mode() can only be called from Reporter.preprocess().');
        return mode(suite);
      },
      skipSharding() {
        if (!active) throw Error('TestRun.skipSharding() can only be called from Reporter.preprocess().');
        if (sharding && sharding !== reporter) throw Error("Multiple reporters called 'skipSharding'");
        sharding = reporter;
      },
    };
    return {api, close:() => { active = false; }};
  }

  for (const reporter of reporters) {
    if (!reporter.instance.preprocess) continue;
    const testRun = testRunFor(reporter);
    try { await reporter.instance.preprocess({config, suite:root, testRun:testRun.api}); }
    finally { testRun.close(); }
  }
  return {skipSharding:Boolean(sharding)};
}
