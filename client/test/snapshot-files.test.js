import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { test } from 'node:test';
import { expect, withSoftAssertions } from '../expect.js';
import { runWithTestContext } from '../test.js';

function fixture(t, projectName = 'chromium') {
  const root = mkdtempSync(join(tmpdir(), 'blood-snapshot-test-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const file = join(root, 'sample.spec.js');
  const snapshots = file + '-snapshots';
  const output = join(root, 'test-results');
  const outputCalls = [];
  const info = {
    titlePath: ['example', 'status'],
    file,
    project: {name: projectName},
    outputPath(...parts) {
      outputCalls.push(parts);
      mkdirSync(output, {recursive: true});
      return join(output, ...parts);
    },
    attachments: [],
    attach(name, options) { this.attachments.push({ name, ...options }); },
  };
  return {
    root, snapshots, output, outputCalls, info, attachments: info.attachments,
    baseline(name, bytes) {
      const path = join(snapshots, name);
      mkdirSync(dirname(path), {recursive: true});
      writeFileSync(path, bytes);
      return path;
    },
    run(callback) { return runWithTestContext({info}, callback); },
  };
}

test('anonymous snapshots follow the title path and preserve the index across value types', t => {
  const f = fixture(t);
  f.baseline('example-status-1.txt', 'ok');
  f.baseline('example-status-2.dat', Buffer.from([1, 2]));
  f.run(() => {
    expect('ok').toMatchSnapshot();
    expect('ok').toMatchSnapshot({name:'example-status-1.txt'});
    expect(Buffer.from([1, 2])).toMatchSnapshot();
  });
});

test('named string snapshots prefer the project reference and fall back to a shared file', t => {
  const f = fixture(t);
  f.baseline('status.txt', 'shared');
  f.baseline('status-chromium.txt', 'ready\n');
  f.baseline('details/current.json', '{"ready":true}');

  f.run(() => {
    assert.equal(expect('ready').toMatchSnapshot('status.txt'), undefined);
    expect('shared').not.toMatchSnapshot('status.txt');
    expect('{"ready":true}\n').toMatchSnapshot(['details', 'current.json']);
  });
  assert.deepEqual(f.outputCalls, []);
  assert.deepEqual(f.attachments, []);
});

test('text mismatch attaches the baseline, original received text and line diff', t => {
  const f = fixture(t, '');
  const baseline = f.baseline('status.txt', 'first\nold\nlast\n');
  const received = 'first\nnew\nlast';

  f.run(() => assert.throws(() => expect(received, 'status changed').toMatchSnapshot('status.txt'), error => {
    const result = error.matcherResult;
    assert.equal(result.name, 'toMatchSnapshot');
    assert.equal(result.pass, false);
    assert.equal(result.expected, baseline);
    assert.equal(result.message, error.message);
    assert.match(error.message, /^status changed\n\nexpect\(string\)/);
    assert.match(error.message, /-old\n  \+new/);
    assert.ok(result.actual.startsWith(f.output + sep));
    assert.equal(readFileSync(result.actual, 'utf8'), received);
    // The results folder also holds the baseline.
    assert.equal(readFileSync(join(f.output, 'status-expected.txt'), 'utf8'), 'first\nold\nlast\n');
    assert.deepEqual(result.attachments, [
      {name: 'status-expected.txt', path: baseline, contentType: 'text/plain'},
      {name: 'status-actual.txt', path: result.actual, contentType: 'text/plain'},
    ]);
    assert.deepEqual(f.attachments, result.attachments);
    return true;
  }));
  assert.equal(readFileSync(baseline, 'utf8'), 'first\nold\nlast\n');
});

test('Buffer snapshots compare exact bytes and preserve binary output', t => {
  const f = fixture(t);
  const reference = Buffer.from([0, 0xff, 0x80]);
  const received = Buffer.from([0, 0xff, 0x80, 10]);
  const baseline = f.baseline('data-chromium.bin', reference);

  f.run(() => {
    expect(received.subarray(0, -1)).toMatchSnapshot('data.bin');
    expect(received).not.toMatchSnapshot('data.bin');
    assert.throws(() => expect(received).toMatchSnapshot('data.bin'), error => {
      const result = error.matcherResult;
      assert.equal(result.pass, false);
      assert.equal(result.expected, baseline);
      assert.deepEqual(readFileSync(result.actual), received);
      assert.match(error.message, /Buffers differ \(3 expected bytes, 4 received bytes\)/);
      assert.equal(result.attachments[1].contentType, 'application/octet-stream');
      return true;
    });
  });
  assert.deepEqual(readFileSync(baseline), reference);
});

test('missing baselines fail in either polarity and only positive failure writes an artifact', t => {
  const f = fixture(t);
  f.run(() => {
    assert.throws(() => expect('draft').not.toMatchSnapshot('new.txt'), error => {
      assert.equal(error.matcherResult.pass, true);
      assert.match(error.message, /doesn't exist/);
      return true;
    });
    assert.deepEqual(f.outputCalls, []);
    assert.throws(() => expect('draft').toMatchSnapshot('new.txt'), error => {
      const result = error.matcherResult;
      assert.equal(result.pass, false);
      assert.equal(result.expected, join(f.snapshots, 'new-chromium.txt'));
      assert.equal(readFileSync(result.actual, 'utf8'), 'draft');
      assert.equal(result.diff, undefined);
      assert.deepEqual(f.attachments.map(item => item.name), ['new-1-actual.txt']);
      return true;
    });
  });
  assert.equal(existsSync(f.snapshots), false);
});

test('negating a matching snapshot fails without creating comparison files', t => {
  const f = fixture(t);
  const baseline = f.baseline('status.txt', 'ready');
  f.run(() => assert.throws(() => expect('ready').not.toMatchSnapshot('status.txt'), error => {
    assert.equal(error.matcherResult.name, 'toMatchSnapshot');
    assert.equal(error.matcherResult.pass, true);
    assert.equal(error.matcherResult.expected, baseline);
    assert.match(error.message, /should be different/);
    return true;
  }));
  assert.deepEqual(f.outputCalls, []);
});

test('soft failures preserve separate artifacts and promised values can match', async t => {
  const f = fixture(t);
  f.baseline('status.txt', 'ready');
  await f.run(async () => {
    await expect(Promise.resolve('ready')).resolves.toMatchSnapshot('status.txt');
    await assert.rejects(() => withSoftAssertions(() => {
      expect.soft('first').toMatchSnapshot('status.txt');
      expect.soft('second').toMatchSnapshot('status.txt');
    }), error => {
      assert.ok(error instanceof AggregateError);
      const [first, second] = error.errors.map(e => e.matcherResult.actual);
      assert.notEqual(first, second);
      assert.equal(readFileSync(first, 'utf8'), 'first');
      assert.equal(readFileSync(second, 'utf8'), 'second');
      return true;
    });
  });
});

test('snapshot names reject traversal and require a supported value and test context', t => {
  assert.throws(() => expect('ready').toMatchSnapshot('status.txt'), /must be called during the test/);
  const f = fixture(t);
  f.run(() => {
    for (const name of [[], ['..', 'out.txt'], ['C:', 'out.txt'], ['a', '/tmp/out.txt'], [, 'out.txt']])
      assert.throws(() => expect('ready').toMatchSnapshot(name), /snapshot filename/);
    for (const value of [undefined, 1, {}, new Uint8Array([0])])
      assert.throws(() => expect(value).toMatchSnapshot('status.txt'), /Expected a string or Buffer/);
  });
  assert.deepEqual(readdirSync(f.root), []);
});

test('snapshot lookup refuses linked roots, folders and baseline files', {skip: process.platform === 'win32'}, t => {
  const f = fixture(t);
  const outside = join(f.root, 'outside');
  mkdirSync(outside);
  const outsideFile = join(outside, 'status.txt');
  writeFileSync(outsideFile, 'private');

  symlinkSync(outside, f.snapshots);
  f.run(() => assert.throws(() => expect('private').toMatchSnapshot('status.txt'), /regular snapshot directory/));
  unlinkSync(f.snapshots);
  mkdirSync(f.snapshots);
  symlinkSync(outside, join(f.snapshots, 'nested'));
  symlinkSync(outsideFile, join(f.snapshots, 'status-chromium.txt'));
  f.run(() => {
    assert.throws(() => expect('private').toMatchSnapshot(['nested', 'status.txt']), /regular snapshot directory/);
    assert.throws(() => expect('private').toMatchSnapshot('status.txt'), /regular snapshot file/);
  });
  assert.deepEqual(f.outputCalls, []);
  assert.equal(readFileSync(outsideFile, 'utf8'), 'private');
});

function modeFixture(t, updateSnapshots, options = {}) {
  const f = fixture(t, '');
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  f.info.config = {updateSnapshots};
  Object.assign(f.info.project, options);
  return {...f, lines, path:join(f.snapshots, 'status.txt')};
}

test('update modes create, replace or keep baselines', t => {
  for (const mode of ['missing', 'changed', 'all']) {
    const f = modeFixture(t, mode);
    f.run(() => expect('first').toMatchSnapshot('status.txt'));
    assert.equal(readFileSync(f.path, 'utf8'), 'first');
    assert.deepEqual(f.lines, ["A snapshot doesn't exist at " + f.path + ', writing actual.']);
    // The newline is within the tolerance. Only "all" rewrites the file.
    f.run(() => expect('first\n').toMatchSnapshot('status.txt'));
    assert.equal(readFileSync(f.path, 'utf8'), mode === 'all' ? 'first\n' : 'first');
    const change = () => f.run(() => expect('second').toMatchSnapshot('status.txt'));
    if (mode === 'missing') assert.throws(change, /-first/);
    else change();
    assert.equal(readFileSync(f.path, 'utf8'), mode === 'missing' ? 'first' : 'second');
    f.run(() => expect('third').not.toMatchSnapshot('status.txt'));
    assert.equal(readFileSync(f.path, 'utf8'), mode === 'missing' ? 'first' : 'second');
    t.mock.restoreAll();
  }
});

test('by default a new baseline fails the test without stopping it or retrying', async t => {
  const f = modeFixture(t, 'default');
  let reached = false;
  await assert.rejects(f.run(() => withSoftAssertions(() => {
    expect('first', 'with a message').toMatchSnapshot('status.txt');
    expect(Buffer.from([1])).toMatchSnapshot('data.bin');
    reached = true;
  })), error => {
    assert.equal(error.errors.length, 2);
    assert.match(error.errors[0].message, /writing actual/);
    return true;
  });
  assert.ok(reached);
  assert.equal(f.info._hasNonRetriableError, true);
  assert.equal(readFileSync(f.path, 'utf8'), 'first');
  f.run(() => assert.throws(() => expect('x').not.toMatchSnapshot('other.txt'), /won't write them automatically/));
  assert.equal(existsSync(join(f.snapshots, 'other.txt')), false);
});

test('a path template selects the only baseline and ignored snapshots are not read', t => {
  const f = modeFixture(t, 'missing');
  Object.assign(f.info.project, {name:'Mobile Safari', testDir:f.root, configDir:f.root, snapshotDir:f.root,
    snapshotPathTemplate:'shots/{testFileName}{/projectName}/{testName}/{arg}{-snapshotSuffix}{ext}'});
  f.info.snapshotSuffix = '';
  f.run(() => expect('ready').toMatchSnapshot(['a', 'status.txt']));
  const path = join(f.root, 'shots/sample.spec.js/Mobile-Safari/example-status/a/status.txt');
  assert.equal(readFileSync(path, 'utf8'), 'ready');
  // The default location is not a fallback for a template.
  f.info.config.updateSnapshots = 'none';
  f.baseline('other.txt', 'ready');
  f.run(() => assert.throws(() => expect('ready').toMatchSnapshot('other.txt'), /doesn't exist/));
  f.info.project.ignoreSnapshots = true;
  f.run(() => {
    expect('anything').toMatchSnapshot('other.txt');
    expect('anything').not.toMatchSnapshot('other.txt');
  });
});

test('updating never writes through a link', {skip: process.platform === 'win32'}, t => {
  const f = modeFixture(t, 'all');
  const outside = join(f.root, 'outside.txt');
  writeFileSync(outside, 'private');
  mkdirSync(f.snapshots);
  symlinkSync(outside, f.path);
  f.run(() => assert.throws(() => expect('changed').toMatchSnapshot('status.txt'), /regular snapshot file/));
  assert.equal(readFileSync(outside, 'utf8'), 'private');
});
