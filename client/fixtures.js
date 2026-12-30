// Dependency-ordered fixture pool and runner for Playwright-compatible JS/TS tests.
import { AsyncLocalStorage } from 'node:async_hooks';
import { locationLabel } from './fixture-validation.js';
import { projectMode } from './project-mode.js';

const declarationSites = new WeakMap();
export function setFixtureSite(group, location) {
  if (!declarationSites.has(group)) declarationSites.set(group, location);
}

let runWithContext;
let getActiveContext;
export function setFixtureContextRunner(run, get) {
  runWithContext = run;
  getActiveContext = get;
}

// Loading goes on after a wrong declaration, so that all of them are reported together.
const dependencyErrors = [];
export function reportDeclaration(message, location) {
  const error = Error(message);
  if (location) error.stack = message + '\n    at ' + location.file + ':' + location.line + ':' + location.column;
  dependencyErrors.push(error);
}
export function registrationDependencies(fn, location, options) {
  try { return parseFixtureDependencies(fn, options); }
  catch (error) {
    if (!projectMode) throw error;
    reportDeclaration(error.message, location);
    return [];
  }
}

export function checkRegistrationErrors() {
  if (!dependencyErrors.length) return;
  const problems = dependencyErrors.splice(0).map(error => error.stack);
  throw Object.assign(Error(problems.join('\n')), {problems});
}

// A worker fixture resumes after use() in the async context of the test
// that created it. Its teardown belongs to the current worker boundary.
const workerPhase = new AsyncLocalStorage();
export const isWorkerTeardown = () => workerPhase.getStore()?.closing === true;

const VALID_OPTION_KEYS = new Set(['scope', 'option', 'auto', 'box', 'title', 'timeout']);
let nextRegistrationId = 1;
// Worker compatibility follows the identity of the implementation and
// its overridden fixture. Equal strings can share an instance, but two
// closures from the same factory can capture different environments.
const workerIds = new Map();
function workerRegistrationId(reg) {
  const key = JSON.stringify([reg.name, reg.superReg?.id]);
  let ids = workerIds.get(key);
  if (!ids) workerIds.set(key, ids = new Map());
  const implementation = reg.fn ?? reg.value;
  if (!ids.has(implementation)) ids.set(implementation, reg.id);
  return ids.get(implementation);
}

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
      const rest = inner.slice(i).split(',')[0].trim();
      if (projectMode)
        throw new TypeError('Rest property "' + rest + '" is not supported. List all used fixtures explicitly, separated by comma.');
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
  if (projectMode)
    throw new TypeError('Fixture "' + name + '" has unknown { scope: \'' + String(scope) + '\' }.');
  throw new TypeError(`Invalid scope for fixture "${name}": ${String(scope)}`);
}

function normalizeFixture(name, raw, previous, location) {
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

    if (previous && projectMode) {
      const kind = scope !== previous.scope ? "scope: '" + previous.scope + "'" :
        options.option !== undefined && Boolean(options.option) !== Boolean(previous.configurable) ? 'option: ' + Boolean(previous.configurable) : undefined;
      if (kind) {
        reportDeclaration('Fixture "' + name + '" has already been registered as a { ' + kind + ' } fixture defined in ' +
          locationLabel(previous.location) + '.', location);
        return previous;
      }
    }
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

    const deps = registrationDependencies(entry, location);
    if (deps.includes(name) && !previous && !projectMode) {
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
    const deps = registrationDependencies(raw, location);
    if (deps.includes(name) && !previous && !projectMode) {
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
  constructor(registrations = new Map(), registrationOrder = [], parent, definitions) {
    this._registrations = registrations;
    this._order = registrationOrder;
    this._parent = parent;
    this._definitions = definitions;
    this._configured = new WeakMap();
    this._uses = new WeakMap();
  }

  static createBase(defs = {}) {
    const registrations = new Map();
    const order = [];
    for (const [name, spec] of Object.entries(defs)) {
      const reg = {
        id: nextRegistrationId++,
        name,
        isOption: Boolean(spec.isOption),
        configurable: Boolean(spec.isOption || spec.configurable),
        value: spec.value,
        fn: spec.fn || null,
        deps: spec.fn ? parseFixtureDependencies(spec.fn) : [],
        scope: spec.scope || 'test',
        auto: spec.auto || false,
        box: spec.box,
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

  // Apply project defaults where each option is declared, before later
  // overrides. A function override can depend on that configured parent.
  withOptions(options) {
    if (!options || !Object.keys(options).length) return this;
    if (this._configured.has(options)) return this._configured.get(options);
    let pool = this;
    if (this._parent) {
      pool = this._parent.withOptions(options).extend(this._definitions, options);
    } else {
      const entries = Object.entries(options).filter(([key, value]) => value !== undefined && this.get(key)?.configurable);
      if (entries.length) pool = this.extend(Object.fromEntries(entries), options);
    }
    this._configured.set(options, pool);
    return pool;
  }

  extend(fixtures = {}, options) {
    if (!isPlainObject(fixtures)) {
      throw new TypeError('Fixtures definition must be a plain object');
    }
    const next = new Map(this._registrations);
    const nextOrder = [...this._order];
    for (const [name, raw] of Object.entries(fixtures)) {
      const previous = next.get(name);
      const declared = isFixtureTuple(raw) && raw[1].option;
      const configured = options && Object.hasOwn(options, name) && options[name] !== undefined &&
        (declared || previous?.configurable && !this._parent);
      let reg;
      if (raw === undefined && previous?.configurable) {
        reg = previous;
        while (reg.superReg && !reg.configured) reg = reg.superReg;
      } else {
        const value = declared && configured ? [options[name], raw[1]] : raw;
        const inheritedWorker = projectMode && previous?.scope === 'worker' && typeof value === 'function';
        reg = normalizeFixture(name, inheritedWorker ? [value, {scope:'worker'}] : value, previous, declarationSites.get(fixtures));
        if (reg === previous) continue;
        if (reg.scope === 'worker') reg.id = workerRegistrationId(reg);
        reg.location = declarationSites.get(fixtures);
        reg.configurable = Boolean(declared || previous?.configurable);
        reg.configured = Boolean(configured);
      }
      if (!previous) nextOrder.push(name);
      next.set(name, reg);
    }
    return new FixturePool(next, nextOrder, this, fixtures);
  }

  withUses(useGroups) {
    let pool = this;
    for (const group of useGroups) {
      if (group && Object.keys(group).length > 0) {
        if (!pool._uses.has(group)) pool._uses.set(group, pool.extend(group));
        pool = pool._uses.get(group);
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

  // Whether resolving these fixtures sets up `target` without going through
  // `through`, which itself depends on it.
  reaches(names, target, through) {
    const seen = new Set();
    const visit = reg => {
      if (!reg || seen.has(reg) || reg.name === through) return false;
      if (reg.name === target) return true;
      seen.add(reg);
      // An override can depend on the fixture of the same name before it.
      return reg.deps.some(name => visit(name === reg.name ? reg.superReg : this.get(name)));
    };
    return names.some(name => visit(this.get(name)));
  }

  workerSignature() {
    const parts = [];
    for (const name of this._order) {
      const reg = this._registrations.get(name);
      if (reg && reg.scope === 'worker' && !reg.external) {
        parts.push(reg.id);
      }
    }
    return parts.sort((a,b) => a - b).join('|');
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
    if (used && projectMode) throw new Error('Cannot provide fixture value for the second time');
    if (used) throw new Error(`Fixture "${reg.name}" called use() more than once`);
    used = true;
    readyResolve({value});
    await teardownPromise;
  };

  let finishError = null;
  let hasFinishError = false;
  const phase = reg.scope === 'worker' ? {closing: false} : null;
  const workerInfo = phase && info && {
    config:info.config, project:info.project, workerIndex:info.workerIndex, parallelIndex:info.parallelIndex,
  };
  // A worker fixture can outlive its first test. Its teardown reports to the last one.
  let current = info;
  const reportCustom = Boolean(info?._reportStep && reg.location && runWithContext && getActiveContext);
  const startFixtureStep = () => {
    if (!reportCustom || reg.box) return null;
    const ctx = getActiveContext();
    const step = current._reportStep?.('fixture', 'Fixture "' + (reg.title ?? reg.name) + '"', ctx?.activeStep ?? current._phase, reg.location);
    if (step?.record && reg.location) step.record.location = reg.location;
    return step;
  };
  let setupStep = startFixtureStep();
  let teardownStep = null;
  let teardownDone;
  const stepHolder = {
    activeStep: setupStep?.record ?? (reg.box === 'self' ? (getActiveContext()?.activeStep ?? info?._phase) : undefined),
  };
  const runInFixtureContext = (fn) => {
    if (!reportCustom) return fn();
    const baseCtx = getActiveContext() ?? { info, steps: [] };
    if (reg.box === true) {
      // Hide both the fixture step and any nested steps/API calls inside it.
      const suppressed = Object.create(baseCtx.info ?? info);
      Object.defineProperty(suppressed, '_reportStep', { value: undefined, configurable: true });
      Object.defineProperty(suppressed, '_steps', { value: undefined, configurable: true });
      return runWithContext({ ...baseCtx, info: suppressed, activeStep: undefined }, fn);
    }
    const fixtureCtx = {...baseCtx};
    Object.defineProperties(fixtureCtx, {
      activeStep: {enumerable:true, get:() => stepHolder.activeStep},
      ...(phase && {info:{enumerable:true, get:() => current}}),
    });
    return runWithContext(fixtureCtx, fn);
  };
  const wrappedUse = async (value) => {
    setupStep?.end();
    setupStep = null;
    if (used && projectMode) throw new Error('Cannot provide fixture value for the second time');
    if (used) throw new Error(`Fixture "${reg.name}" called use() more than once`);
    used = true;
    readyResolve({value});
    await teardownPromise;
    if (teardownStep) teardownDone = teardownStep;
  };
  const invoke = () => runInFixtureContext(() => reg.fn(depsObject, wrappedUse, phase ? workerInfo : info));
  const finishPromise = Promise.resolve()
    .then(() => phase ? workerPhase.run(phase, invoke) : invoke())
    .then(() => {
      if (!used) {
        if (projectMode) throw Error('use() was not called in fixture "' + reg.name + '"');
        throw new Error(`Fixture "${reg.name}" did not call use()`);
      }
      setupStep?.end();
      teardownDone?.end();
      teardownStep?.end();
    })
    .catch(error => {
      hasFinishError = true;
      finishError = error;
      setupStep?.end(error);
      teardownDone?.end(error);
      teardownStep?.end(error);
      if (!used) readyReject(error);
    });

  const {value} = await readyPromise;
  return {
    reg,
    value,
    teardown: async last => {
      if (phase) phase.closing = true;
      if (phase && last?._reportStep) current = last;
      teardownStep = startFixtureStep();
      stepHolder.activeStep = teardownStep?.record ?? (reg.box === 'self' ? (getActiveContext()?.activeStep ?? info?._phase) : undefined);
      teardownStart();
      await finishPromise;
      teardownStep?.end();
      if (phase) phase.closing = false;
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

  async resolveFor(pool, deps, options) {
    const {args} = await this.resolveArguments(pool, deps, options);
    return args;
  }

  // Returning the fixture object directly from an async function would
  // invoke a user-supplied fixture named "then" as a Promise continuation.
  async resolveArguments(pool, deps, { scope = 'test', includeAuto = false, hookName = null, info = undefined } = {}) {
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
      args[name] = (await this._resolveReg(reg, pool, resolving, resolvingSet, scope, info)).value;
    }
    return {args};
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

  async setupTestAuto(pool, info = undefined, allHook = false) {
    const resolving = [];
    const resolvingSet = new Set();
    for (const reg of pool.autoFixtures('test')) {
      if (allHook && reg.auto !== 'all-hooks-included') continue;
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
      return {value:this._externalValues.get(reg.name)};
    }

    const cache = reg.scope === 'worker' ? this._workerInstances : this._testInstances;
    if (cache.has(reg.id)) {
      return cache.get(reg.id);
    }

    if (resolvingSet.has(reg.id)) {
      const cycleStart = resolving.findIndex(entry => entry.id === reg.id);
      const names = resolving.slice(cycleStart).map(entry => entry.name);
      throw new Error(`Fixture cycle detected: ${[...names, reg.name].join(' -> ')}`);
    }

    if (reg.isOption) {
      const instance = { reg, value: reg.value, teardown: null };
      cache.set(reg.id, instance);
      return instance;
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
        depsObject[depName] = (await this._resolveReg(depReg, pool, resolving, resolvingSet, reg.scope, info)).value;
      }

      const time = info?._clock?.fixture(reg);
      const setup = () => runFixtureInstance(reg, depsObject, info);
      const instance = time ? await time('setup', setup) : await setup();
      instance.time = time;
      cache.set(reg.id, instance);
      stack.push(instance);
      return instance;
    } finally {
      resolving.pop();
      resolvingSet.delete(reg.id);
    }
  }

  async teardownScope(scope, info, last) {
    const isWorker = scope === 'worker';
    const stack = isWorker ? this._workerStack : this._testStack;
    const cache = isWorker ? this._workerInstances : this._testInstances;
    const errors = [];
    while (stack.length > 0) {
      const instance = stack.pop();
      if (instance.teardown) {
        try {
          const teardown = () => instance.teardown(last);
          if (instance.time) await instance.time('teardown', teardown);
          else await teardown();
        } catch (error) {
          errors.push(error);
          if (info && info.status !== 'timedOut') info.status = 'failed';
        }
      }
    }
    cache.clear();
    if (isWorker) this._workerSignature = null;
    return errors;
  }
}
