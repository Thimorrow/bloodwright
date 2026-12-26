// Project selection for the trusted inline fixture. Each group is indivisible:
// a sequential file, a serial/default subtree, or independent parallel tests.
export function testGroups(specs, parallelism) {
  const groups = [];
  for (const pool of Map.groupBy(specs, spec => spec.workerPool).values()) {
    for (const file of Map.groupBy(pool, spec => spec.path).values()) {
      const sequential = [], hooks = [], parallel = new Map();
      for (const spec of file) {
        if (!spec.parallel) sequential.push(spec);
        else if (!spec.sequential && spec.allHooks) hooks.push(spec);
        else {
          const key = spec.sequential || spec;
          if (!parallel.has(key)) parallel.set(key, []);
          parallel.get(key).push(spec);
        }
      }
      if (sequential.length) groups.push(sequential);
      groups.push(...parallel.values());
      const size = Math.ceil(hooks.length / parallelism);
      for (let i = 0; i < hooks.length; i += size) groups.push(hooks.slice(i, i + size));
    }
  }
  return groups;
}

function readShard(value, weightString) {
  const parts = typeof value === 'string' ? value.split('/') : [value?.current, value?.total];
  const [current, total] = parts.map(Number);
  if (parts.length !== 2 || parts.some(p => !/^\d+$/.test(String(p))) ||
      !Number.isSafeInteger(total) || total > 10000 || current < 1 || current > total)
    throw Error('Invalid shard, expected a positive index and total such as 1/3');
  const weights = weightString === undefined ? Array(total).fill(1) : weightString.split(':').map(Number);
  if (weights.length !== total || weights.some(v => !Number.isSafeInteger(v) || v < 1 || v > 1000000))
    throw Error('Expected one positive integer weight for each shard');
  return {current, total, weights};
}

function shardSelection(groups, {current, weights}) {
  const active = groups.map(group => group.filter(item => item.expectedStatus !== 'skipped').length);
  const sizes = active.some(Boolean) ? active : groups.map(group => group.length);
  const sum = numbers => numbers.reduce((a, b) => a + b, 0);
  const total = sum(sizes), weight = sum(weights);
  const shares = weights.map(value => Math.floor(total * value / weight));
  const remainder = total - sum(shares);
  for (let i = 0; i < remainder; ++i) ++shares[i];
  const start = sum(shares.slice(0, current - 1));
  const end = start + shares[current - 1];
  let at = 0;
  const included = new Set();
  for (const [i, group] of groups.entries()) {
    // A group belongs to the shard containing its first active test.
    // Entirely skipped groups stay with the preceding group.
    const position = sizes[i] ? at : Math.max(0, at - 1);
    if (position >= start && position < end)
      for (const spec of group) included.add(spec);
    at += sizes[i];
  }
  return included;
}

// Resolve project links before importing modules. An explicitly excluded
// project is visited only if it is required by another selected project.
export function projectGraph(catalog, params) {
  const names = [params.project ?? []].flat();
  const byName = name => {
    const matches = catalog.filter(item => item.project.name === name);
    if (matches.length !== 1) throw Error('Expected one project named ' + name);
    return matches[0];
  };
  const patterns = names.map(name => new RegExp('^' + name.split('*').map(RegExp.escape).join('.*') + '$', 'i'));
  for (const [i, pattern] of patterns.entries())
    if (!catalog.some(({project}) => pattern.test(project.name))) throw Error('Unknown project: ' + names[i]);
  for (const item of catalog) {
    const {project} = item;
    item.requested = names.length ? patterns.some(pattern => pattern.test(project.name)) : project.default !== false;
    item.deps = project.dependencies.map(byName);
    if (project.teardown) {
      item.cleanup = byName(project.teardown);
      item.cleanup.owners ??= [];
      item.cleanup.owners.push(item);
    }
  }
  for (const item of catalog) {
    if (item.owners && item.deps.length)
      throw Error('Teardown project ' + item.project.name + ' must not have dependencies');
    for (const dep of item.deps) {
      if (dep.owners)
        throw Error('Project ' + item.project.name + ' must not depend on a teardown project ' + dep.project.name);
    }
  }
  const visiting = new Set();
  function visit(item, required) {
    if (visiting.has(item)) throw Error('Circular dependency detected between projects.');
    if (required) item.required = true;
    if (item.visit) return;
    item.visit = true;
    visiting.add(item);
    for (const dep of item.deps) visit(dep, true);
    if (item.cleanup) visit(item.cleanup, true);
    visiting.delete(item);
  }
  for (const item of catalog) if (item.requested) visit(item, false);
}

// Shard only top-level tests. Re-attach the prerequisites of the surviving
// projects in full. An explicit filter can turn a prerequisite into a root.
export function selectProjects(catalog, shardValue, weights) {
  const shard = shardValue === undefined ? undefined : readShard(shardValue, weights);
  const candidates = catalog.filter(item => item.requested && item.runs.some(run => run.length));
  const dependencies = new Set();
  function collect(item, set) {
    for (const dep of [...item.deps, ...(item.cleanup ? [item.cleanup] : [])]) {
      if (set.has(dep)) continue;
      set.add(dep);
      collect(dep, set);
    }
  }
  for (const item of candidates) collect(item, dependencies);
  const roots = candidates.filter(item => !dependencies.has(item));
  const groups = shard ? roots.flatMap(item => item.runs.flatMap(specs => testGroups(specs, shard.total))) : [];
  const selection = shard && shardSelection(groups, shard);
  const selected = new Set();
  for (const item of roots) {
    if (selection) item.runs = item.runs.map(run => run.filter(spec => selection.has(spec)));
    if (!item.runs.some(run => run.length)) continue;
    selected.add(item);
    collect(item, selected);
  }
  const active = catalog.filter(item => selected.has(item));
  for (const item of active) {
    if (!roots.includes(item)) item.runs = item.prerequisites;
    item.after = new Set(item.deps);
  }
  // Teardown runs after the transitive dependents of each owner. Nested
  // teardowns run inside-out. A teardown shared by multiple owners runs once.
  for (const item of active) {
    if (!item.cleanup) continue;
    const seen = new Set();
    function visit(parent) {
      if (seen.has(parent)) return;
      seen.add(parent);
      item.cleanup.after.add(parent);
      if (parent.cleanup && parent.cleanup !== item.cleanup) item.cleanup.after.add(parent.cleanup);
      for (const child of active) if (child.deps.includes(parent)) visit(child);
    }
    visit(item);
  }
  const phases = [];
  const done = new Set();
  while (done.size < active.length) {
    const ready = active.filter(item => !done.has(item) && [...item.after].every(dep => done.has(dep)));
    if (!ready.length) throw Error('Circular dependency detected between projects.');
    // Keep teardown work outside the ordinary failure budget.
    for (const cleanup of [false, true]) {
      const partition = ready.filter(item => Boolean(item.owners) === cleanup);
      if (partition.length) phases.push(partition);
    }
    for (const item of ready) done.add(item);
  }
  return {phases, emptyShard: Boolean(shard && groups.length && !selection.size)};
}
