// The pinned runner compiles test files to CommonJS unless the package is an
// ES module. Node loads them as ES modules, so supply the CommonJS names that
// such files expect. The preamble shares line one to keep line numbers.
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

export function commonNames() {
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!url.startsWith('file:') || url.includes('/node_modules/') || !/\.[jt]sx?$/.test(url) ||
          !String(result.format).startsWith('module') || result.source == null) return result;
      const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
      const uses = name => new RegExp('\\b' + name + '\\b').test(source) &&
        !new RegExp('\\b(?:const|let|var|function|import)\\s+\\{?\\s*' + name + '\\b').test(source);
      const path = fileURLToPath(url);
      let preamble = '';
      if (uses('__filename')) preamble += `const __filename=${JSON.stringify(path)};`;
      if (uses('__dirname')) preamble += `const __dirname=${JSON.stringify(path.slice(0, path.lastIndexOf('/')))};`;
      if (uses('require')) preamble += `const require=process.getBuiltinModule('module').createRequire(${JSON.stringify(url)});`;
      return preamble ? {...result, source:preamble + source} : result;
    },
  });
}
