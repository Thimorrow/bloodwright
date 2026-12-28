import ts from '../../bench/node_modules/typescript/lib/typescript.js';
import { resolve } from 'node:path';

const core = '.reference/playwright/packages/playwright-core/types/types.d.ts';
const runner = '.reference/playwright/packages/playwright/types/';
const upstream = [core, runner + 'test.d.ts', runner + 'testReporter.d.ts'];
const local = ['client/index.d.ts', 'client/test.d.ts', 'client/expect.d.ts'];
const flags = ts.TypeFormatFlags.NoTruncation;
export function location(n) {
  const file = n.getSourceFile();
  return file.fileName.replace(process.cwd() + '/', '') + ':' + (file.getLineAndCharacterOfPosition(n.getStart()).line + 1);
}
function union(t) { return t.isUnion() ? t.types : [t]; }

export function surface(paths) {
  const program = ts.createProgram(paths, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, skipLibCheck: true,
    typeRoots: [resolve('bench/node_modules/@types')],
    paths: {'playwright-core': [resolve(core)]},
  });
  const errors = program.getSyntacticDiagnostics();
  if (errors.length) throw Error(ts.flattenDiagnosticMessageText(errors[0].messageText, '\n'));
  const check = program.getTypeChecker();
  const types = new Map(), values = new Map();
  const typeOf = s => check.getTypeOfSymbolAtLocation(s, s.valueDeclaration ?? s.declarations?.[0] ?? program.getSourceFile(paths[0]));
  for (const path of paths) {
    const source = program.getSourceFile(path);
    if (!source?.symbol) throw Error('Missing declarations: ' + path);
    const matchers = {PageOnlyMatchers:'PageAssertions',LocatorOnlyMatchers:'LocatorAssertions',
      APIResponseOnlyMatchers:'APIResponseAssertions',ValueMatchers:'GenericAssertions'};
    for (const decl of source.statements) {
      const key = decl.name?.text;
      if (ts.isInterfaceDeclaration(decl) && (Object.hasOwn(matchers,key) || Object.values(matchers).includes(key)))
        types.set(matchers[key] ?? key,check.getTypeAtLocation(decl));
    }
    for (let s of check.getExportsOfModule(source.symbol)) {
      const exportName=s.name;
      if (s.flags & ts.SymbolFlags.Alias) s = check.getAliasedSymbol(s);
      if (!s.declarations?.length || exportName.startsWith('_') && !['_android','_electron'].includes(exportName)) continue;
      if (s.flags & ts.SymbolFlags.Type) types.set(exportName, check.getDeclaredTypeOfSymbol(s));
      if (s.flags & ts.SymbolFlags.Value) values.set(exportName, typeOf(s));
    }
  }
  // Some public objects are only reachable through a property.
  for (const [owner,key,name] of [['Page','keyboard','Keyboard'],['Page','mouse','Mouse'],
    ['Page','touchscreen','Touchscreen'],['BrowserContext','tracing','Tracing'],
    ['Page','clock','Clock'],['Page','coverage','Coverage']]) {
    const prop = types.get(owner)?.getProperty(key);
    if (prop && !types.has(name)) types.set(name, check.getNonNullableType(typeOf(prop)));
  }
  for (const [key,t] of values) if (!types.has(key)) types.set(key,t);
  for (const [key,name] of [['request','APIRequest'],['selectors','Selectors']])
    if (!types.has(name) && values.has(key)) types.set(name,values.get(key));
  const show = t => check.typeToString(t, undefined, flags);
  function member(t, node) {
    const signatures = [], events = new Set();
    for (const sig of check.getNonNullableType(t).getCallSignatures()) {
      const params = sig.parameters.map((param,i) => {
        const raw = typeOf(param);
        const type = check.getNonNullableType(raw);
        const decl = param.valueDeclaration ?? param.declarations?.[0] ?? {};
        const fields = {};
        if (i === 0 && ['on','once','waitForEvent','addListener'].includes(node.name?.text)) {
          for (const part of union(check.getBaseConstraintOfType(type) ?? type))
            if (part.isStringLiteral()) events.add(part.value);
        }
        // Keep unions separate from their common-property intersection.
        for (const part of union(type)) {
          if (!(part.flags & ts.TypeFlags.Object || part.isIntersection()) ||
              part.getCallSignatures().length || check.isArrayType(part)) continue;
          for (const field of part.getProperties()) {
            if (!field.declarations?.length || field.name.startsWith('__@')) continue;
            const ft = typeOf(field);
            if (!ft.getCallSignatures().length || param.name === 'options')
              fields[field.name] = show(ft);
          }
        }
        return {name:param.name, type:show(raw), optional:!!(decl.questionToken || decl.initializer),
          rest:!!decl.dotDotDotToken, fields, open:!!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) ||
            type.getStringIndexType())};
      });
      signatures.push({params, returns:show(sig.getReturnType())});
    }
    return {source:location(node), signatures, events:[...events], type:signatures.length ? undefined : show(t)};
  }
  const result = {};
  for (const [name,t] of types) {
    if (name==='devices') continue; // Compare the actual dictionary separately.
    const members = {};
    if (t.getCallSignatures().length) members['()'] = member(t,t.getCallSignatures()[0].declaration);
    for (const m of t.getProperties()) {
      if (!m.declarations?.length || m.name.startsWith('_')) continue;
      members[m.name] = member(typeOf(m),m.declarations[0]);
    }
    result[name] = members;
  }
  return result;
}

export function compare(a,b) {
  const missingTypes = [], members = [];
  for (const [owner, props] of Object.entries(a)) {
    if (!Object.hasOwn(b,owner)) missingTypes.push(owner);
    for (const [key, expected] of Object.entries(props)) {
      const actual = Object.hasOwn(b,owner) && Object.hasOwn(b[owner],key) ? b[owner][key] : null;
      const issues = [], options = [], events = [];
      if (!actual) issues.push(Object.hasOwn(b,owner) ? 'missing-member' : 'unmatched-type');
      else {
        const sig = actual.signatures;
        if (!!expected.signatures.length !== !!sig.length) issues.push('kind');
        if (expected.type !== actual.type) issues.push('property-type');
        if (expected.signatures.length !== sig.length) issues.push('overloads');
        for (const e of expected.events) if (!actual.events.includes(e)) events.push(e);
        for (const s of expected.signatures) {
          if (!sig.some(x=>x.returns===s.returns)) issues.push('return-type');
          if (!sig.some(x=>x.params.length===s.params.length && x.params.every((p,i)=>
            p.type===s.params[i].type && p.optional===s.params[i].optional && p.rest===s.params[i].rest)))
            issues.push('parameters');
          s.params.forEach((p,i) => {
            if (!/^(options|opts|config)$/.test(p.name)) return;
            for (const field of Object.keys(p.fields)) {
              if (!sig.some(x=>x.params[i]?.open || x.params[i]?.rest || Object.hasOwn(x.params[i]?.fields ?? {},field)))
                options.push({index:i,field});
            }
          });
        }
      }
      members.push({id:owner+'.'+key, expected, actual, issues:[...new Set(issues)], events,
        options:[...new Map(options.map(o=>[o.index+'.'+o.field,o])).values()]});
    }
  }
  return {missingTypes,members};
}
export function declarations() { return compare(surface(upstream),surface(local)); }
