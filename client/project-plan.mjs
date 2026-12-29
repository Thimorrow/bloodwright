import { availableParallelism } from 'node:os';
import { validateCaptures } from './project-artifacts.mjs';
import { resolve } from 'node:path';
import { packageRoot } from './project-files.mjs';

export function workers(value = '50%') {
  if (typeof value === 'string' && /^\d+%$/.test(value))
    return Math.max(1, Math.min(16, Math.floor(availableParallelism() * parseInt(value) / 100)));
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 16) throw Error('Expected 1 to 16 workers or a percentage');
  return count;
}

const browsers = ['chromium', 'firefox', 'webkit'];
export const updateModes = ['all', 'changed', 'missing', 'none', 'default'];

export function snapshotSettings(options, dir, values) {
  const template = options.snapshotPathTemplate;
  if (template !== undefined && typeof template !== 'string') throw Error('Expected a string for snapshotPathTemplate');
  const expect = {...options.expect};
  const {stylePath} = expect.toHaveScreenshot ?? {};
  if (stylePath) expect.toHaveScreenshot = {...expect.toHaveScreenshot, stylePath:[stylePath].flat().map(path => resolve(dir, path))};
  return {
    expect, configDir:dir, snapshotPathTemplate:template,
    snapshotDir:resolve(dir, options.snapshotDir ?? options.testDir ?? '.'),
    ignoreSnapshots:values['ignore-snapshots'] ?? options.ignoreSnapshots ?? false,
  };
}

export function projectPlan(config, dir, values) {
  if (config.shard !== undefined && config.shard !== null) {
    const {current, total} = config.shard;
    if (!Number.isInteger(current) || !Number.isInteger(total) || current < 1 || current > total)
      throw Error('Invalid shard: expected 1 <= current <= total');
  }
  const ids = new Set();
  const browser = values.browser?.toLowerCase();
  if (browser && !['all', ...browsers].includes(browser))
    throw Error('Unsupported browser "' + values.browser + '", must be one of "all", "chromium", "firefox" or "webkit"');
  const engines = browser && (browser === 'all' ? browsers : [browser]).map(name => ({name, use:{browserName:name}}));
  const projects = (engines ?? config.projects ?? [{}]).map(override => {
    const options = {...config, ...override};
    const use = {...config.use, ...override.use};
    if (values.trace) use.trace = typeof use.trace === 'object' ? {...use.trace, mode:values.trace} : values.trace;
    if (values.headed) use.headless = false;
    const server = override.webServer;
    const name = options.name ?? '';
    let id = name;
    for (let i = 1; ids.has(id); ++i) id = name + i;
    ids.add(id);
    if (server?.port && use.baseURL === undefined) use.baseURL = 'http://localhost:' + server.port;
    const project = {
      name, id, ...snapshotSettings(options, dir, values), testDir:resolve(dir, options.testDir ?? '.'),
      outputDir:values.output ? resolve(process.cwd(), values.output) : options.outputDir ? resolve(dir, options.outputDir) : resolve(packageRoot(dir) ?? dir, 'test-results'),
      dependencies:override.dependencies ?? [], teardown:override.teardown,
      webServer:server ? [server].flat() : [], use, metadata:options.metadata ?? {},
      fullyParallel:values['fully-parallel'] ?? options.fullyParallel ?? false,
      timeout:Number(values.timeout ?? options.timeout ?? 30000),
      retries:Number(values.retries ?? options.retries ?? 0),
      repeatEach:options.repeatEach ?? 1, workers:workers(values.workers ?? options.workers),
    };
    return {project, options, owners:[], enabled:override.default !== false, deps:[], after:new Set()};
  });
  function lookup(name) {
    const matches = projects.filter(entry => entry.project.name === name);
    if (!matches.length) throw Error('Unknown project ' + name);
    if (matches.length > 1) throw Error('Ambiguous project dependency or teardown ' + name);
    return matches[0];
  }
  const teardowns = new Set();
  for (const entry of projects) {
    entry.deps = entry.project.dependencies.map(lookup);
    if (entry.project.teardown) {
      entry.teardown = lookup(entry.project.teardown);
      teardowns.add(entry.teardown);
      entry.teardown.owners.push(entry);
    }
  }
  for (const entry of projects) {
    if (teardowns.has(entry) && entry.deps.length) throw Error('Teardown project cannot have dependencies');
    if (entry.deps.some(dep => teardowns.has(dep))) throw Error('Cannot depend on a teardown project');
  }
  const selected = new Set();
  for (const name of values.project ?? []) {
    const pattern = new RegExp('^' + name.split('*').map(RegExp.escape).join('.*') + '$', 'i');
    const matches = projects.filter(entry => pattern.test(entry.project.name));
    if (!matches.length) throw Error('Unknown project ' + name);
    for (const entry of matches) selected.add(entry);
  }
  const active = new Set();
  function include(entry, dependency) {
    if (dependency) entry.dependency = true;
    if (active.has(entry)) return;
    active.add(entry);
    const {use} = entry.project;
    validateCaptures(use);
    if (use.channel || use.connectOptions)
      throw Error('Browser channels and remote connections are unsupported in configured projects');
    if (values['no-deps']) { entry.deps = []; entry.owners = []; entry.teardown = undefined; return; }
    for (const dep of entry.deps) include(dep, true);
    if (entry.teardown) include(entry.teardown, true);
  }
  for (const entry of projects) {
    entry.selected = values.project ? selected.has(entry) : entry.enabled;
    if (entry.selected) include(entry, false);
  }

  // A teardown waits for every consumer of its setup, including indirect
  // consumers. Ordering edges do not block cleanup if a test failed.
  for (const entry of active) {
    for (const dep of entry.deps) entry.after.add(dep);
    if (values['no-deps']) continue;
    const seen = new Set();
    function visit(ancestor) {
      if (seen.has(ancestor)) return;
      seen.add(ancestor);
      if (ancestor.teardown) ancestor.teardown.after.add(entry);
      for (const dep of ancestor.deps) visit(dep);
    }
    visit(entry);
  }
  const plan = [];
  while (active.size) {
    const ready = projects.filter(entry => active.has(entry) && ![...entry.after].some(dep => active.has(dep)));
    if (!ready.length) throw Error('Circular dependency between projects');
    for (const entry of ready) { active.delete(entry); plan.push(entry); }
  }
  return {plan, projects:projects.map(entry => entry.project)};
}

// CLI filters apply to roots. Recompute the closure after selection so that a
// mistyped file or title cannot run setup tests and turn an empty run green.
export async function selectProjects(plan, matches) {
  if (!plan.some(entry => entry.dependency)) return plan;
  const roots = [];
  for (const entry of plan) if (entry.selected && await matches(entry)) roots.push(entry);
  return closure(plan, roots);
}

export function closure(plan, roots) {
  const needed = new Set();
  for (const entry of plan) entry.dependency = false;
  function add(entry, dependency) {
    if (dependency) entry.dependency = true;
    if (needed.has(entry)) return;
    needed.add(entry);
    for (const dep of entry.deps) add(dep, true);
    if (entry.teardown) add(entry.teardown, true);
  }
  for (const entry of roots) add(entry, false);
  return plan.filter(entry => needed.has(entry));
}
