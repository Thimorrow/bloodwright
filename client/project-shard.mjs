// Split the tests of all projects between machines like Playwright. Every shard
// computes the same groups and keeps those which start in its own range.

export function shardWeights(value, total) {
  if (!value) return Array(total).fill(1);
  const weights = value.split(':').map(part => parseInt(part, 10));
  if (weights.some(weight => !(weight >= 0))) throw Error('PWTEST_SHARD_WEIGHTS="' + value + '" weights must be non-negative numbers');
  if (weights.length !== total) throw Error('PWTEST_SHARD_WEIGHTS number of weights must match the shard total of ' + total);
  if (!weights.some(Boolean)) throw Error('PWTEST_SHARD_WEIGHTS="' + value + '" needs at least one positive weight');
  return weights;
}

// Tests which one worker has to run in order stay together. All repetitions of
// a test share its group.
function groupsOf(specs, fullyParallel, total) {
  const files = new Map();
  for (const spec of specs) {
    const file = files.get(spec.path) ?? files.set(spec.path, {general:[], parallel:new Map(), hooks:new Map()}).get(spec.path);
    const {mode, hooks, groups} = spec.definition;
    // The first scope is the file itself.
    const scopes = [{mode:mode ?? (fullyParallel ? 'parallel' : undefined), hooks}, ...groups];
    const sequential = scopes.findIndex(scope => scope.mode === 'serial' || scope.mode === 'default');
    if (!scopes.some(scope => scope.mode === 'parallel')) file.general.push(spec);
    else {
      const alone = sequential < 0;
      const [map, key] = alone && scopes.some(scope => scope.hooks) ? [file.hooks, spec.title] :
        [file.parallel, alone ? spec.title : JSON.stringify(groups.slice(0, sequential).map(({title, location}) => [title, location]))];
      (map.get(key) ?? map.set(key, []).get(key)).push(spec);
    }
  }
  return [...files.values()].flatMap(({general, parallel, hooks}) => {
    const shared = [...hooks.values()], size = Math.ceil(shared.length / total), parts = [];
    for (let i = 0; i < shared.length; i += size) parts.push(shared.slice(i, i + size).flat());
    return [...general.length ? [general] : [], ...parallel.values(), ...parts];
  });
}

const skipped = ({type}) => type === 'skip' || type === 'fixme';

// Compute the global split once, before setup projects can change the catalog.
export function shardPlan(projects, {current, total}, weights) {
  const groups = projects.flatMap(({specs, fullyParallel}) => groupsOf(specs, fullyParallel, total));
  // Skipped tests take no time and count only if there is nothing else.
  let sizes = groups.map(group => group.filter(spec => ![...spec.definition.annotations, ...spec.annotated ?? []].some(skipped)).length);
  if (!sizes.some(Boolean)) sizes = groups.map(group => group.length);
  const tests = sizes.reduce((a, b) => a + b, 0), sum = weights.reduce((a, b) => a + b, 0);
  const shares = weights.map(weight => Math.floor(weight * tests / sum));
  for (let rest = tests - shares.reduce((a, b) => a + b, 0), i = 0; i < rest; i++) shares[i % total]++;
  const from = shares.slice(0, current - 1).reduce((a, b) => a + b, 0), to = from + shares[current - 1];
  const kept = new Set();
  let start = 0;
  groups.forEach((group, index) => {
    // A group belongs to the shard of its first test, a skipped one to that of its predecessor.
    const position = sizes[index] ? start : Math.max(start - 1, 0);
    if (position >= from && position < to) for (const spec of group) kept.add(spec);
    start += sizes[index];
  });
  // Only shards with work in this project will run its setup. Keep existing
  // assignments by test ID. A new group belongs to the shard that owns the
  // first original test of the project, even if setup removed that test.
  const assigned = new Map(), first = new Map();
  for (const group of groups) for (const spec of group) {
    assigned.set(spec.id, kept.has(spec));
    if (!first.has(spec.projectId)) first.set(spec.projectId, kept.has(spec));
  }
  function refresh(specs, fullyParallel) {
    const selected = new Set();
    for (const group of groupsOf(specs, fullyParallel, total)) {
      const anchor = group.find(spec => assigned.has(spec.id));
      const here = anchor ? assigned.get(anchor.id) : first.get(group[0].projectId);
      for (const spec of group) if (assigned.get(spec.id) ?? here) selected.add(spec);
    }
    return selected;
  }
  return {kept, refresh};
}
