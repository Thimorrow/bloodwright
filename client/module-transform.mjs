// TypeScript lowering shared by the project loader and the inline runner.
import { fileURLToPath } from 'node:url';

// The caller supplies the compiler so that loading it never re-enters its hooks.
export function transformModule(ts, url, source) {
  const fileName = fileURLToPath(url);
  const { outputText, diagnostics } = ts.transpileModule(source, {
    fileName,
    reportDiagnostics: true,
    // An ESNext target would keep decorators, which Node cannot parse.
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
      jsx: ts.JsxEmit.ReactJSX, inlineSourceMap: true, inlineSources: true },
  });
  const failure = diagnostics?.find(item => item.category === ts.DiagnosticCategory.Error && item.file);
  if (failure) {
    const { line, character } = failure.file.getLineAndCharacterOfPosition(failure.start);
    const error = new SyntaxError(fileName + ':' + (line + 1) + ':' + (character + 1) + ': ' +
      ts.flattenDiagnosticMessageText(failure.messageText, '\n'));
    // The loader's own frames say nothing about the user's mistake.
    error.stack = error.name + ': ' + error.message;
    throw error;
  }
  // Stack traces of the lowered code must name the user's lines.
  process.setSourceMapsEnabled(true);
  return { format: 'module', source: outputText, shortCircuit: true };
}
