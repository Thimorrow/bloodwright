// TypeScript lowering shared by the project loader and the inline runner.
// Like Playwright, sources in a package without "type": "module" are
// compiled to CommonJS. Module scopes only have their types removed.
import { readFileSync, statSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import { codeFrame } from './diagnostics.mjs';

const own = new URL('.', import.meta.url);
const styles = new Set(['.css', '.less', '.scss']);
const file = path => statSync(path, { throwIfNoEntry: false })?.isFile();

export function isCommonJS(fileName) {
  const extension = extname(fileName);
  if (extension === '.cts' || extension === '.cjs') return true;
  if (extension === '.mts' || extension === '.mjs') return false;
  for (let dir = dirname(fileName); ; dir = dirname(dir)) {
    const manifest = join(dir, 'package.json');
    if (file(manifest)) {
      try { return JSON.parse(readFileSync(manifest, 'utf8')).type !== 'module'; }
      catch { return true; }
    }
    // A bare file without any package keeps module semantics.
    if (dir === dirname(dir)) return false;
  }
}

// The JSX and class field settings of the nearest tsconfig, including its
// bases and referenced projects. Path aliases belong to the resolver.
function settings(ts, fileName) {
  let config;
  for (let dir = dirname(fileName); !config; dir = dirname(dir)) {
    config = ['tsconfig.json', 'jsconfig.json'].map(name => join(dir, name)).find(file);
    if (dir === dirname(dir)) break;
  }
  if (!config) return {};
  const read = path => ts.getParsedCommandLineOfConfigFile(path, {}, {
    ...ts.sys, readDirectory: () => [], onUnRecoverableConfigFileDiagnostic: () => {},
  });
  const parsed = read(config);
  if (!parsed) return {};
  const all = [parsed.options, ...(parsed.projectReferences ?? [])
    .filter(ref => file(ref.path)).map(ref => read(ref.path)?.options ?? {})];
  const jsx = all.find(options => options.jsx !== undefined || options.jsxImportSource) ?? {};
  const fields = all.find(options => options.useDefineForClassFields !== undefined || options.target !== undefined);
  return {
    jsx,
    useDefineForClassFields: fields?.useDefineForClassFields ??
      (fields ? fields.target >= ts.ScriptTarget.ES2022 : true),
  };
}

function compilerOptions(ts, fileName, commonjs) {
  const { jsx = {}, useDefineForClassFields = true } = settings(ts, fileName);
  const classic = jsx.jsx === ts.JsxEmit.React;
  return {
    // An ESNext target would keep decorators, which Node cannot parse.
    target: ts.ScriptTarget.ES2022,
    module: commonjs ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
    esModuleInterop: true,
    useDefineForClassFields,
    jsx: classic ? ts.JsxEmit.React : jsx.jsx === ts.JsxEmit.ReactJSXDev ? ts.JsxEmit.ReactJSXDev : ts.JsxEmit.ReactJSX,
    ...(classic ? { jsxFactory: jsx.jsxFactory, jsxFragmentFactory: jsx.jsxFragmentFactory }
      : { jsxImportSource: jsx.jsxImportSource }),
    inlineSourceMap: true, inlineSources: true,
  };
}

// The message carries the location and the code frame, because reporters
// print the message and only those stack frames that belong to the user.
function syntaxError(fileName, source, failure, message) {
  const { line, character } = failure.file.getLineAndCharacterOfPosition(failure.start);
  const location = { line: line + 1, column: character + 1 };
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = Infinity;
  const error = new SyntaxError(fileName + ':' + location.line + ':' + location.column + ': ' + message +
    '\n\n   at ' + relative(process.cwd(), fileName) + ':' + location.line + '\n\n' + codeFrame(source, location));
  Error.stackTraceLimit = limit;
  // Keep the chain of user imports. The loader's own frames say nothing
  // about the user's mistake.
  const frames = error.stack.split('\n').filter(frame => /^\s+at /.test(frame) &&
    !/\bnode:/.test(frame) && !frame.includes(own.href) && !frame.includes(fileURLToPath(own)));
  error.stack = [error.name + ': ' + error.message, ...frames].join('\n');
  return error;
}

const IMPORT = '__blood_import__';

function transpile(ts, fileName, source, options) {
  // CommonJS output would call require() through a helper of the module. Keep
  // import(), as a function can also run in a page.
  const keepImports = context => root => {
    const visit = node => ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ?
      context.factory.updateCallExpression(ts.visitEachChild(node, visit, context), context.factory.createIdentifier(IMPORT), undefined,
        node.arguments.map(argument => ts.visitNode(argument, visit))) :
      ts.visitEachChild(node, visit, context);
    return ts.visitNode(root, visit);
  };
  const commonjs = options.module === ts.ModuleKind.CommonJS;
  const run = input => {
    const output = ts.transpileModule(input, { fileName, reportDiagnostics: true, compilerOptions: options,
      ...(commonjs && /\bimport\s*\(/.test(input) && { transformers: { before: [keepImports] } }) });
    // The same length, so that the source map stays exact.
    if (commonjs) output.outputText = output.outputText.replaceAll(IMPORT + '(', 'import'.padEnd(IMPORT.length) + '(');
    return output;
  };
  const failed = result => result.diagnostics?.find(item => item.category === ts.DiagnosticCategory.Error && item.file);
  let result = run(source);
  let failure = failed(result);
  // Babel reads "<T>(value) => value" in TSX as a generic arrow. TypeScript
  // needs the trailing comma, so add it only after the plain parse failed.
  if (failure && fileName.endsWith('.tsx')) {
    const retry = run(source.replace(/(?<=(?:[=(,:?]|=>|\breturn|\bdefault)[ \t]*)<([A-Za-z_$][\w$]*)>(?=\()/g, '<$1,>'));
    if (!failed(retry)) { result = retry; failure = undefined; }
  }
  if (failure) throw syntaxError(fileName, source, failure, ts.flattenDiagnosticMessageText(failure.messageText, '\n'));
  return result.outputText;
}

// TypeScript accepts "await" in a plain function, and Node's own error would
// point into the lowered code with loader frames. Report the user's line.
function checkAwait(fileName, source, output) {
  if (!/\bawait\b/.test(source)) return;
  try { compileFunction(output, ['exports', 'require', 'module', '__filename', '__dirname'], { filename: fileName }); }
  catch (error) {
    const site = /:(\d+)\n.*\n([ \t]*)\^/.exec(error.stack);
    if (!(error instanceof SyntaxError) || !/^await /.test(error.message) || !site) return;
    const map = /sourceMappingURL=data:application\/json[^,]*;base64,([\w+/=]+)/.exec(output);
    const entry = new SourceMap(JSON.parse(Buffer.from(map[1], 'base64'))).findEntry(site[1] - 1, site[2].length);
    if (entry.originalLine === undefined) return;
    const start = { line: entry.originalLine, character: entry.originalColumn };
    throw syntaxError(fileName, source, { start: 0, file: { getLineAndCharacterOfPosition: () => start } }, error.message);
  }
}

// The caller supplies the compiler so that loading it never re-enters its hooks.
// Returns undefined for a source which Node can run unchanged. Pass the load
// hook context so that import() of CommonJS output sees the default export.
export function transformModule(ts, url, source, context) {
  const fileName = fileURLToPath(url);
  const extension = extname(fileName);
  if (styles.has(extension)) return { format: 'commonjs', source: '', shortCircuit: true };
  const commonjs = isCommonJS(fileName);
  if (extension === '.js') {
    // Only ES module syntax in a CommonJS package needs lowering.
    if (!commonjs) return;
    const parsed = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JSX);
    const failure = parsed.parseDiagnostics?.[0];
    if (failure) throw syntaxError(fileName, source, failure, ts.flattenDiagnosticMessageText(failure.messageText, '\n'));
    if (!ts.isExternalModule(parsed)) return;
  }
  let output = transpile(ts, fileName, String(source), compilerOptions(ts, fileName, commonjs));
  // Stack traces of the lowered code must name the user's lines.
  process.setSourceMapsEnabled(true);
  if (!commonjs) {
    output = output.replace(/^([ \t]*(?:import|export)\b[^\n;]*?["'][^"'\n]+["'][ \t]*)assert(?=[ \t]*\{)/gm, '$1with  ');
    return { format: 'module', source: output, shortCircuit: true };
  }
  checkAwait(fileName, String(source), output);
  // "(0, ns_1.test)(" would report the call at the parenthesis. Keep the
  // length so that the source map still points at the callee.
  output = output.replace(/\(0, ([A-Za-z_$][\w$]*_\d+)\.([A-Za-z_$][\w$]*)\)\(/g, '    $1.$2 (');
  // Node gives import() the whole exports object as the default export.
  const conditions = context?.conditions;
  if (!conditions || [...conditions].includes('import')) {
    const footer = '\n;if (Object.keys(exports).join() === "default" && Object(exports.default) === exports.default) module.exports = exports.default;';
    // The source map comment must stay last.
    output = output.replace(/\n\/\/# sourceMappingURL=[^\n]*\s*$/, map => footer + map);
  }
  return { format: 'commonjs', source: output, shortCircuit: true };
}

const regexPrefix = /(?:^|[^\w$)\]}!]|\b(?:return|typeof|case|in|of|do|else|void|delete|throw|new|await|yield|instanceof))\s*$/;

// The code without comments and without the text of strings, templates and
// regular expressions. Return undefined when the compiler must handle the source.
function codeOnly(source, commonjs) {
  const token = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\\n]|\\[\s\S])*'|"(?:[^"\\\n]|\\[\s\S])*"|[`{}/]/g;
  const literal = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))*(`|\$\{|$)/y;
  const pattern = /\/(?:[^/\\[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/\w*/y;
  // Open braces. True marks one which belongs to a template literal.
  const braces = [];
  let output = '', at = 0;
  const template = () => {
    literal.lastIndex = at;
    const [text, end] = literal.exec(source);
    at += text.length;
    if (end === '${') { braces.push(true); output += '${'; } else output += '`';
  };
  for (let match; (token.lastIndex = at, match = token.exec(source));) {
    output += source.slice(at, match.index);
    at = token.lastIndex;
    const text = match[0];
    // CommonJS lowers static JSON imports and re-exports to require().
    // Node's native ESM loader would demand a JSON import attribute instead.
    if (commonjs && /\.json['"]$/i.test(text) && /\b(?:from|import)\s*$/.test(output)) return;
    if (text[0] === "'" || text[0] === '"') output += text[0] + ' ' + text[0];
    else if (text === '`') { output += '`'; template(); }
    else if (text === '{') { braces.push(false); output += text; }
    else if (text === '}') { output += text; if (braces.pop()) template(); }
    else if (text !== '/') output += text.includes('\n') ? '\n' : ' ';
    else {
      pattern.lastIndex = match.index;
      const regex = pattern.exec(source);
      const before = output.slice(-32);
      if (regex && regexPrefix.test(before) && !/(?:\+\+|--)\s*$/.test(before)) { output += '/ /'; at = pattern.lastIndex; }
      else if (regex && !/[\w$\]]\s*$/.test(before)) return;
      else output += '/';
    }
  }
  return output + source.slice(at);
}

// Local names which an import statement declares without the "type" modifier.
function runtimeImports(code) {
  const names = [];
  const rest = code.replace(/\bimport\b(?!\s*[.(])([^'"]*?)\bfrom\s*(['"]) \2/g, (_, clause) => {
    if (/^\s*type\b(?!\s*(?:,|$))/.test(clause)) return '';
    const named = /\{([^}]*)\}/.exec(clause);
    for (const part of [...clause.replace(/\{[^}]*\}/, '').split(','), ...(named?.[1].split(',') ?? [])]) {
      const text = part.trim();
      if (text && !/^type\s+(?!as\b)/.test(text)) names.push(text.split(/\s+/).at(-1));
    }
    return '';
  });
  return { names, rest };
}

// Uses which cannot be part of a type. TypeScript drops an import which only
// types mention, but Node keeps it and then fails to link the module.
function usedAsValue(name, code) {
  const id = '(?<![\\w$.])' + name.replaceAll('$', '\\$') + '(?![\\w$])';
  return new RegExp([
    // Calls through a member, such as test.describe() and test.extend<T>().
    id + '(?:\\s*\\.\\s*[\\w$]+)+(?:<(?:[^<>()=;]|<[^<>()=;]*>)*>)?[ \\t]*[(`]',
    // Calls. Exclude everything that could declare a method of that name.
    id + '[ \\t]*\\(\\s*(?:[\'"`\\d]|[\\w$]+\\s*(?:[.([]|[=!]==|&&|\\|\\||instanceof\\b)|(?:await|new)\\s)',
    '(?:[=(![?&|+\\-:]|=>|\\.\\.\\.)\\s*' + id.replace('.]', ']') + '[ \\t]*\\(',
    id + '[ \\t]*\\([^()]*\\)\\s*\\.',
    '\\b(?:await|return|new|throw|yield)[ \\t]+' + id,
    '\\bclass(?:\\s+[\\w$]+)?\\s+extends\\s+' + id,
    '\\b(?:const|let|var)\\s+[\\w$]+\\s*=\\s*' + id,
  ].join('|')).test(code);
}

// Syntax for which Node has to generate code instead of only removing types.
const generated = [
  // Auto-accessors need emitted code. Named exports may refer only to types.
  /\baccessor\s+[#\w$\[]/, /\bexport\s*\{/,
  /@/, /\benum\s+[\w$]/, /\b(?:namespace|module)\s+[\w$.]+\s*\{/, /\bimport\s+(?:type\s+)?[\w$]+\s*=/, /\bexport\s*=/,
  /\b(?:import|export)\b[^\n;]*?["'][^"'\n]+["'][ \t]*assert[ \t]*\{/,
  // Angle-bracket assertions. A generic arrow function looks the same here.
  /(?:^|[^\w$\s)\]>"'`]|=>|\b(?:return|yield|await|case|default|typeof|void|in|of|else|do|throw))\s*<(?![<=])/,
  /\)\s*<[^<>=;(){}]*>\s*[\w$([{'"`]/,
];

function hasParameterProperty(code) {
  for (const { index, 0: head } of code.matchAll(/\bconstructor\s*\(/g)) {
    let end = index + head.length;
    for (let depth = 1; depth && end < code.length; end++) depth += code[end] === '(' ? 1 : code[end] === ')' ? -1 : 0;
    if (/\b(?:public|private|protected|readonly|override)\s+[\w$]/.test(code.slice(index, end))) return true;
  }
  return false;
}

// The format in which Node can run a ".ts" source by removing its types, or
// undefined if only the compiler gives the same result. It errs towards the
// compiler, which is slower but always correct.
export function nativeFormat(fileName, source, required = false) {
  const commonjs = isCommonJS(fileName);
  const code = codeOnly(source, commonjs);
  // None of these operators can start an assertion.
  const plain = code?.replace(/\+\+|--|<</g, ' ');
  if (code === undefined || generated.some(syntax => syntax.test(plain)) || hasParameterProperty(code)) return;
  const esm = /(?:^|[\n;}])[ \t]*(?:import|export)\b/.test(code);
  if (commonjs) {
    const cjs = /\b(?:require|exports|__dirname|__filename)\b|\bmodule\s*\./.test(code);
    if (!esm && (cjs || extname(fileName) === '.cts')) return 'commonjs-typescript';
    if (extname(fileName) === '.cts' || cjs || required) return;
  }
  const { names, rest } = runtimeImports(code);
  if (names.every(name => usedAsValue(name, rest))) return 'module-typescript';
}
