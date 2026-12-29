import { availableParallelism } from 'node:os';
import { validateCaptures } from './project-artifacts.mjs';
import { resolve } from 'node:path';
import { packageRoot } from './project-files.mjs';
import { maxRetries, retryRules } from './project-config.mjs';

export function workers(value = '50%') {
  const count = parseInt(value);
  if (isNaN(count)) throw Error('Workers ' + value + ' must be a number or percentage.');
  if (count < 1) throw Error('Workers must be a positive number, received ' + count + '.');
  return String(value).endsWith('%') ? Math.max(1, Math.floor(availableParallelism() * count / 100)) : count;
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
    const server = override.webServer, rules = retryRules(values.retries === undefined ? options.retries ?? 0 : Number(values.retries));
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
      retries:maxRetries(rules), repeatEach:Number(values['repeat-each'] ?? options.repeatEach ?? 1),
      workers:values.workers === undefined && override.workers !== undefined ? workers(override.workers) : undefined,
    };
    return {project, options, retryRules:rules, owners:[], enabled:override.default !== false, deps:[], after:new Set()};
  });
  const available = ' Available projects: ' + projects.map(entry => '"' + entry.project.name + '"').join(', ');
  function lookup(name, missing, kind) {
    const matches = projects.filter(entry => entry.project.name === name);
    if (!matches.length) throw Error(missing + " project '" + name + "'");
    if (matches.length > 1) throw Error('Project ' + kind + ' should have unique names, reading ' + name);
    return matches[0];
  }
  const teardowns = new Set();
  for (const entry of projects) {
    const owner = "Project '" + entry.project.name + "' ";
    entry.deps = entry.project.dependencies.map(name => lookup(name, owner + 'depends on unknown', 'dependencies'));
    if (entry.project.teardown) {
      entry.teardown = lookup(entry.project.teardown, owner + 'has unknown teardown', 'teardowns');
      teardowns.add(entry.teardown);
      entry.teardown.owners.push(entry);
    }
  }
  for (const entry of projects) {
    if (teardowns.has(entry) && entry.deps.length) throw Error('Teardown project ' + entry.project.name + ' must not have dependencies');
    for (const dep of entry.deps) if (teardowns.has(dep))
      throw Error('Project ' + entry.project.name + ' must not depend on a teardown project ' + dep.project.name);
  }
  const selected = new Set(), unknown = [];
  for (const name of values.project ?? []) {
    const pattern = new RegExp('^' + name.split('*').map(RegExp.escape).join('.*') + '$', 'i');
    const matches = projects.filter(entry => pattern.test(entry.project.name));
    if (!matches.length && !name.includes('*')) unknown.push('"' + name + '"');
    for (const entry of matches) selected.add(entry);
  }
  if (unknown.length) throw Error('Project(s) ' + unknown.join(', ') + ' not found.' + available);
  if (values.project && !selected.size) throw Error('No projects matched.' + available);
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
    if (!ready.length) throw Error('Circular dependency detected between projects.');
    for (const entry of ready) { active.delete(entry); plan.push(entry); }
  }
  return {plan, projects:projects.map(entry => entry.project)};
}

// CLI filters apply to roots. Recompute the closure after selection so that a
// mistyped file or title cannot run setup tests and turn an empty run green.
export async function selectProjects(plan, matches) {
  if (!plan.some(entry => entry.dependency)) return plan;
  const roots = [];
  // Filters decide about every selected project, also when another one depends on it.
  for (const entry of plan) entry.dependency = false;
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
