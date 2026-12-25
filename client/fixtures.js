// Dependency-ordered fixture pool and runner for Playwright-compatible JS/TS tests.

const VALID_OPTION_KEYS = new Set(['scope', 'option', 'auto', 'box', 'title', 'timeout']);
let nextRegistrationId = 1;

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFixtureTuple(raw) {
  if (!Array.isArray(raw) || raw.length !== 2 || !isPlainObject(raw[1])) return false;
  const keys = Object.keys(raw[1]);
  return keys.every(key => VALID_OPTION_KEYS.has(key));
}

// Skip strings, template literals, line comments, and block comments starting at index i.
function skipStringOrComment(source, i) {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === '/' && next === '/') {
    i += 2;
    while (i < source.length && source[i] !== '\n') i++;
    return i;
  }
  if (ch === '/' && next === '*') {
    i += 2;
    while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
    return Math.min(i + 2, source.length);
  }
  if (ch === '\'' || ch === '"') {
    const quote = ch;
    i++;
    while (i < source.length) {
      if (source[i] === '\\') i += 2;
      else if (source[i] === quote) return i + 1;
      else i++;
    }
    return i;
  }
  if (ch === '`') {
    i++;
    while (i < source.length) {
      if (source[i] === '\\') {
        i += 2;
      } else if (source[i] === '$' && source[i + 1] === '{') {
        i += 2;
        let depth = 1;
        while (i < source.length && depth > 0) {
          const jumped = skipStringOrComment(source, i);
          if (jumped !== i) { i = jumped; continue; }
          if (source[i] === '{') depth++;
          else if (source[i] === '}') depth--;
          i++;
        }
      } else if (source[i] === '`') {
        return i + 1;
      } else {
        i++;
      }
    }
    return i;
  }
  return i;
}

function skipWhitespaceAndComments(source, i) {
  while (i < source.length) {
    if (/\s/.test(source[i])) { i++; continue; }
    if (source[i] === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const next = skipStringOrComment(source, i);
      if (next !== i) { i = next; continue; }
    }
    break;
  }
  return i;
}

function findMatching(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < source.length; ) {
    const jumped = skipStringOrComment(source, i);
    if (jumped !== i) { i = jumped; continue; }
    if (source[i] === openChar) depth++;
    else if (source[i] === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function extractFirstParam(fn) {
  const source = Function.prototype.toString.call(fn).trim();
  let i = skipWhitespaceAndComments(source, 0);
  if (source.startsWith('async', i) && !/[$_\w]/.test(source[i + 5] || '')) {
    i = skipWhitespaceAndComments(source, i + 5);
  }
  if (source.startsWith('function', i) && !/[$_\w]/.test(source[i + 8] || '')) {
    i = skipWhitespaceAndComments(source, i + 8);
    if (source[i] === '*') i = skipWhitespaceAndComments(source, i + 1);
    // Optional function name
    while (i < source.length && /[$_\w]/.test(source[i])) i++;
    i = skipWhitespaceAndComments(source, i);
  } else if (source[i] !== '(') {
    // Either class/object method shorthand `foo(...)` or single-arg arrow `x => ...`
    let nameEnd = i;
    while (nameEnd < source.length && /[$_\w]/.test(source[nameEnd])) nameEnd++;
    const afterName = skipWhitespaceAndComments(source, nameEnd);
    if (source[afterName] === '=' && source[afterName + 1] === '>') {
      return source.slice(i, nameEnd);
    }
    if (source[afterName] === '(') {
      i = afterName;
    } else {
      throw new TypeError(`Cannot parse fixture parameter list: ${source.slice(0, 60)}`);
    }
  }
  if (source[i] !== '(') {
    throw new TypeError(`Cannot parse fixture parameter list: ${source.slice(0, 60)}`);
  }
  const closeParen = findMatching(source, i, '(', ')');
  if (closeParen === -1) {
    throw new TypeError(`Unterminated parameter list: ${source.slice(0, 60)}`);
  }
  const params = source.slice(i + 1, closeParen);
  let start = skipWhitespaceAndComments(params, 0);
  if (start >= params.length) return '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let end = params.length;
  for (let p = start; p < params.length; ) {
    const jumped = skipStringOrComment(params, p);
    if (jumped !== p) { p = jumped; continue; }
    const ch = params[p];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      end = p;
      break;
    }
    p++;
  }
  return params.slice(start, end).trim();
}

function stripTopLevelDefault(param) {
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < param.length; ) {
    const jumped = skipStringOrComment(param, i);
    if (jumped !== i) { i = jumped; continue; }
    const ch = param[i];
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']') depthBracket--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}') depthBrace--;
    else if (ch === '=' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      return param.slice(0, i).trim();
    }
    i++;
  }
  return param.trim();
}

function unquoteKey(token) {
  const quote = token[0];
  let out = '';
  for (let i = 1; i < token.length - 1; i++) {
    if (token[i] === '\\' && i + 1 < token.length - 1) {
      const next = token[++i];
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '\r';
      else if (next === 't') out += '\t';
      else if (next === 'b') out += '\b';
      else if (next === 'f') out += '\f';
      else if (next === 'v') out += '\v';
      else if (next === '0') out += '\0';
      else out += next;
    } else {
      out += token[i];
    }
  }
  void quote;
  return out;
}

function parseObjectPatternKeys(pattern) {
  const inner = pattern.slice(1, -1);
  const deps = [];
  const seen = new Set();
  let i = 0;
  while (i < inner.length) {
    i = skipWhitespaceAndComments(inner, i);
    if (i >= inner.length) break;
    if (inner[i] === ',') { i++; continue; }
    if (inner.startsWith('...', i)) {
      throw new TypeError('Rest property in fixture destructuring is not supported');
    }
    let key;
    if (inner[i] === '\'' || inner[i] === '"') {
      const end = skipStringOrComment(inner, i);
      key = unquoteKey(inner.slice(i, end));
      i = end;
    } else if (inner[i] === '[') {
      throw new TypeError('Computed property in fixture destructuring is not supported');
    } else {
      const start = i;
      while (i < inner.length && /[$_\p{ID_Continue}]/u.test(inner[i])) i++;
      if (i === start) {
        throw new TypeError(`Unexpected token in fixture destructuring: ${inner.slice(i, i + 20)}`);
      }
      key = inner.slice(start, i);
    }
    if (!seen.has(key)) {
      seen.add(key);
      deps.push(key);
    }
    // Skip alias / default value up to the next top-level comma.
    let depthParen = 0;
    let depthBracket = 0;
    let depthBrace = 0;
    while (i < inner.length) {
      const jumped = skipStringOrComment(inner, i);
      if (jumped !== i) { i = jumped; continue; }
      const ch = inner[i];
      if (ch === '(') depthParen++;
      else if (ch === ')') depthParen--;
      else if (ch === '[') depthBracket++;
      else if (ch === ']') depthBracket--;
      else if (ch === '{') depthBrace++;
      else if (ch === '}') depthBrace--;
      else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        i++;
        break;
      }
      i++;
    }
  }
  return deps;
}

export function parseFixtureDependencies(fn, { allowPlaceholder = false } = {}) {
  if (typeof fn !== 'function') return [];
  const rawParam = extractFirstParam(fn);
  if (!rawParam) return [];
  const param = stripTopLevelDefault(rawParam);
  if (allowPlaceholder && param === '_') return [];
  if (!param.startsWith('{') || !param.endsWith('}')) {
    throw new TypeError(`First argument must use the object destructuring pattern: ${param}`);
  }
  return parseObjectPatternKeys(param);
}

function validateAuto(auto, name) {
  if (auto === undefined || auto === false || auto === true || auto === 'all-hooks-included') {
    return auto;
  }
  throw new TypeError(`Invalid auto option for fixture "${name}": ${String(auto)}`);
}

function validateScope(scope, name) {
  if (scope === undefined) return undefined;
  if (scope === 'test' || scope === 'worker') return scope;
  throw new TypeError(`Invalid scope for fixture "${name}": ${String(scope)}`);
}

function normalizeFixture(name, raw, previous) {
  if (!name) throw new TypeError('Fixture name must not be empty');
  const id = nextRegistrationId++;

  if (isFixtureTuple(raw)) {
    const [entry, options] = raw;
    const explicitScope = validateScope(options.scope, name);
    const auto = validateAuto(options.auto, name);
    const isOption = Boolean(options.option);
    const scope = isOption
      ? (explicitScope ?? previous?.scope ?? 'test')
      : (explicitScope ?? 'test');

    if (previous && explicitScope && explicitScope !== previous.scope) {
      throw new Error(`Fixture "${name}" has already been registered as a ${previous.scope} fixture`);
    }
    if (previous && !isOption && scope !== previous.scope) {
      throw new Error(`Fixture "${name}" has already been registered as a ${previous.scope} fixture`);
    }

    const effectiveAuto = auto !== undefined ? auto : (previous?.auto ?? false);
    if (isOption || typeof entry !== 'function') {
      return {
        id,
        name,
        isOption: true,
        value: entry,
        fn: null,
        deps: [],
        scope,
        auto: effectiveAuto,
        superReg: previous || null,
        external: false,
        title: options.title,
        box: options.box,
        timeout: options.timeout,
      };
    }

    const deps = parseFixtureDependencies(entry);
    if (deps.includes(name) && !previous) {
      throw new Error(`Fixture "${name}" has no previous definition to override`);
    }
    return {
      id,
      name,
      isOption: false,
      value: undefined,
      fn: entry,
      deps,
      scope,
      auto: effectiveAuto,
      superReg: previous || null,
      external: false,
      title: options.title,
      box: options.box,
      timeout: options.timeout,
    };
  }

  if (typeof raw === 'function') {
    if (previous && previous.scope === 'worker') {
      throw new Error(`Fixture "${name}" has already been registered as a worker fixture`);
    }
    const deps = parseFixtureDependencies(raw);
    if (deps.includes(name) && !previous) {
      throw new Error(`Fixture "${name}" has no previous definition to override`);
    }
    return {
      id,
      name,
      isOption: false,
      value: undefined,
      fn: raw,
      deps,
      scope: 'test',
      auto: previous?.auto ?? false,
      superReg: previous || null,
      external: false,
    };
  }

  // Plain value: option definition or option override (inherits existing scope and auto).
  return {
    id,
    name,
    isOption: true,
    value: raw,
    fn: null,
    deps: [],
    scope: previous?.scope ?? 'test',
    auto: previous?.auto ?? false,
    superReg: previous || null,
    external: false,
  };
}

export class FixturePool {
  constructor(registrations = new Map(), registrationOrder = []) {
    this._registrations = registrations;
    this._order = registrationOrder;
  }

  static createBase(defs = {}) {
    const registrations = new Map();
    const order = [];
    for (const [name, spec] of Object.entries(defs)) {
      const reg = {
        id: nextRegistrationId++,
        name,
        isOption: Boolean(spec.isOption),
        value: spec.value,
        fn: spec.fn || null,
        deps: spec.fn ? parseFixtureDependencies(spec.fn) : [],
        scope: spec.scope || 'test',
        auto: spec.auto || false,
        superReg: null,
        external: Boolean(spec.external),
      };
      registrations.set(name, reg);
      order.push(name);
    }
    return new FixturePool(registrations, order);
  }

  has(name) {
    return this._registrations.has(name);
  }

  get(name) {
    return this._registrations.get(name);
  }

  extend(fixtures = {}) {
    if (!isPlainObject(fixtures)) {
      throw new TypeError('Fixtures definition must be a plain object');
    }
    const next = new Map(this._registrations);
    const nextOrder = [...this._order];
    for (const [name, raw] of Object.entries(fixtures)) {
      const previous = next.get(name);
      const reg = normalizeFixture(name, raw, previous);
      if (!previous) nextOrder.push(name);
      next.set(name, reg);
    }
    return new FixturePool(next, nextOrder);
  }

  withUses(useGroups) {
    let pool = this;
    for (const group of useGroups) {
      if (group && Object.keys(group).length > 0) {
        pool = pool.extend(group);
      }
    }
    return pool;
  }

  autoFixtures(scope) {
    const result = [];
    for (const name of this._order) {
      const reg = this._registrations.get(name);
      if (reg && reg.scope === scope && reg.auto) {
        result.push(reg);
      }
    }
    return result;
  }

  workerSignature() {
    const parts = [];
    for (const name of this._order) {
      const reg = this._registrations.get(name);
      if (reg && reg.scope === 'worker' && !reg.external) {
        parts.push(`${name}#${reg.id}`);
      }
    }
    return parts.join('|');
  }
}

async function runFixtureInstance(reg, depsObject, info) {
  let used = false;
  let teardownStart;
  const teardownPromise = new Promise(resolve => { teardownStart = resolve; });
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  const use = async (value) => {
    if (used) throw new Error(`Fixture "${reg.name}" called use() more than once`);
    used = true;
    readyResolve(value);
    await teardownPromise;
  };

  let finishError = null;
  let hasFinishError = false;
  const finishPromise = Promise.resolve()
    .then(() => reg.fn(depsObject, use, info))
    .then(() => {
      if (!used) {
        throw new Error(`Fixture "${reg.name}" did not call use()`);
      }
    })
    .catch(error => {
      hasFinishError = true;
      finishError = error;
      if (!used) readyReject(error);
    });

  const value = await readyPromise;
  return {
    reg,
    value,
    teardown: async () => {
      teardownStart();
      await finishPromise;
      if (hasFinishError) throw finishError;
    },
  };
}

export class FixtureRunner {
  constructor() {
    this._workerInstances = new Map();
    this._workerStack = [];
    this._workerSignature = null;
    this._testInstances = new Map();
    this._testStack = [];
    this._externalValues = new Map();
    this._externalLoaders = new Map();
  }

  setExternal(name, value) {
    this._externalValues.set(name, value);
    this._externalLoaders.delete(name);
  }

  setExternalLoader(name, loader) {
    this._externalLoaders.set(name, loader);
    this._externalValues.delete(name);
  }

  get workerSignature() {
    return this._workerSignature;
  }

  hasWorkerSignatureChanged(pool) {
    return this._workerSignature !== null && this._workerSignature !== pool.workerSignature();
  }

  async resolveFor(pool, deps, { scope = 'test', includeAuto = false, hookName = null, info = undefined } = {}) {
    const names = [];
    const seen = new Set();
    if (includeAuto) {
      for (const reg of pool.autoFixtures(scope)) {
        if (!seen.has(reg.name)) { seen.add(reg.name); names.push(reg.name); }
      }
    }
    for (const dep of deps) {
      if (!seen.has(dep)) { seen.add(dep); names.push(dep); }
    }

    const args = {};
    const resolving = [];
    const resolvingSet = new Set();
    for (const name of names) {
      const reg = pool.get(name);
      if (!reg) {
        if (hookName) {
          throw new Error(`Unknown fixture "${name}" requested by ${hookName}`);
        }
        throw new Error(`Unknown fixture "${name}"`);
      }
      if (scope === 'worker' && reg.scope === 'test') {
        if (hookName) {
          throw new Error(`"${hookName}" hook cannot depend on test-scoped fixture "${name}"`);
        }
        throw new Error(`Cannot use test-scoped fixture "${name}" in worker scope`);
      }
      args[name] = await this._resolveReg(reg, pool, resolving, resolvingSet, scope, info);
    }
    return args;
  }

  async setupWorkerAuto(pool, info = undefined) {
    const sig = pool.workerSignature();
    if (this._workerSignature === null) {
      this._workerSignature = sig;
    }
    const resolving = [];
    const resolvingSet = new Set();
    for (const reg of pool.autoFixtures('worker')) {
      await this._resolveReg(reg, pool, resolving, resolvingSet, 'worker', info);
    }
  }

  async setupTestAuto(pool, info = undefined) {
    const resolving = [];
    const resolvingSet = new Set();
    for (const reg of pool.autoFixtures('test')) {
      await this._resolveReg(reg, pool, resolving, resolvingSet, 'test', info);
    }
  }

  async _resolveReg(reg, pool, resolving, resolvingSet, callerScope, info) {
    if (reg.external) {
      if (!this._externalValues.has(reg.name)) {
        if (this._externalLoaders.has(reg.name)) {
          const loaded = await this._externalLoaders.get(reg.name)();
          this._externalValues.set(reg.name, loaded);
        } else {
          throw new Error(`External fixture "${reg.name}" is not available`);
        }
      }
      return this._externalValues.get(reg.name);
    }

    const cache = reg.scope === 'worker' ? this._workerInstances : this._testInstances;
    if (cache.has(reg.id)) {
      return cache.get(reg.id).value;
    }

    if (resolvingSet.has(reg.id)) {
      const cycleStart = resolving.findIndex(entry => entry.id === reg.id);
      const names = resolving.slice(cycleStart).map(entry => entry.name);
      throw new Error(`Fixture cycle detected: ${[...names, reg.name].join(' -> ')}`);
    }

    if (reg.isOption) {
      const instance = { reg, value: reg.value, teardown: null };
      cache.set(reg.id, instance);
      return instance.value;
    }

    const stack = reg.scope === 'worker' ? this._workerStack : this._testStack;
    if (reg.scope === 'worker' && this._workerSignature === null) {
      this._workerSignature = pool.workerSignature();
    }

    resolving.push(reg);
    resolvingSet.add(reg.id);
    try {
      const depsObject = {};
      for (const depName of reg.deps) {
        const depReg = depName === reg.name ? reg.superReg : pool.get(depName);
        if (!depReg) {
          throw new Error(`Fixture "${reg.name}" depends on unknown fixture "${depName}"`);
        }
        if (reg.scope === 'worker' && depReg.scope === 'test') {
          throw new Error(`Worker fixture "${reg.name}" cannot depend on test fixture "${depName}"`);
        }
        if (callerScope === 'worker' && depReg.scope === 'test') {
          throw new Error(`Worker fixture "${reg.name}" cannot depend on test fixture "${depName}"`);
        }
        depsObject[depName] = await this._resolveReg(depReg, pool, resolving, resolvingSet, reg.scope, info);
      }

      const instance = await runFixtureInstance(reg, depsObject, info);
      cache.set(reg.id, instance);
      stack.push(instance);
      return instance.value;
    } finally {
      resolving.pop();
      resolvingSet.delete(reg.id);
    }
  }

  async teardownScope(scope) {
    const isWorker = scope === 'worker';
    const stack = isWorker ? this._workerStack : this._testStack;
    const cache = isWorker ? this._workerInstances : this._testInstances;
    const errors = [];
    while (stack.length > 0) {
      const instance = stack.pop();
      if (instance.teardown) {
        try {
          await instance.teardown();
        } catch (error) {
          errors.push(error);
        }
      }
    }
    cache.clear();
    if (isWorker) this._workerSignature = null;
    return errors;
  }
}
