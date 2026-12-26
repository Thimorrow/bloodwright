// Validation uses registration locations, never the text inside a test body.
import { relative } from 'node:path';

export function locationLabel(location) {
  return location ? relative(process.cwd(), location.file) + ':' + location.line + ':' + location.column : '<builtin>';
}

export function fixtureProblems(pool, entry, file, options) {
  const issues = [];
  const issue = (message, location) => issues.push(message + (location ?
    '\n    at ' + location.file + ':' + location.line + ':' + location.column : ''));
  const testSite = {file, ...entry.location};
  const validate = (deps, label, location) => {
    for (const name of deps ?? []) {
      if (!pool.has(name)) issue(label + ' has unknown parameter "' + name + '".', location);
    }
  };
  validate(entry.deps, 'Test', testSite);
  for (const scope of entry.scopes) {
    for (const kind of ['beforeAll', 'beforeEach', 'afterEach', 'afterAll']) {
      for (const hook of scope[kind]) validate(hook.deps, kind + ' hook', hook.location ?? testSite);
    }
    for (const mod of scope.modifiers) validate(mod.deps, mod.type + ' modifier', mod.location ?? testSite);
  }
  for (const name of Object.keys(options ?? {})) {
    const reg = entry.pool.get(name);
    if (reg && !reg.configurable)
      issue('Fixture "' + name + '" cannot be overridden in the configuration "use" section. Only fixtures registered with { option: true } can be set in the config.', reg.location);
  }

  const sorted = [...pool._registrations.keys()].sort().map(key => pool.get(key));
  const pending = [], done = new Set();
  function visit(reg) {
    if (done.has(reg)) return;
    const start = pending.indexOf(reg);
    if (start >= 0) {
      const cycle = pending.slice(start);
      const visible = cycle.filter(item => !item.box);
      const path = visible.length ? visible : cycle;
      path.push(path[0]);
      const names = path.map(item => '"' + item.name + '"').join(' -> ');
      const sites = path.map(item => locationLabel(item.location)).join(' -> ');
      issue('Fixtures ' + names + ' form a dependency cycle: ' + sites, reg.location);
      return;
    }
    pending.push(reg);
    for (const name of reg.deps) {
      const parent = name === reg.name ? reg.superReg : pool.get(name);
      if (!parent) {
        const reason = name === reg.name ? 'references itself, but does not have a base implementation.' :
          'has unknown parameter "' + name + '".';
        issue('Fixture "' + reg.name + '" ' + reason, reg.location);
      } else if (reg.scope === 'worker' && parent.scope === 'test') {
        issue('worker fixture "' + reg.name + '" cannot depend on a test fixture "' + name +
          '" defined in ' + locationLabel(parent.location) + '.', reg.location);
      } else visit(parent);
    }
    pending.pop();
    done.add(reg);
  }
  for (const reg of sorted) if (!reg.box) visit(reg);
  for (const reg of sorted) if (reg.box) visit(reg);
  return issues;
}
