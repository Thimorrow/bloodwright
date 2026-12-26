// Some pinned fixture packages import helpers which can install software,
// start child processes or access devices. Only load their declarations in
// the read-only discovery subprocess. Never change resolution for a test run.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const ref = pathToFileURL(resolve('.reference/playwright/tests') + '/').href;
if (process.argv[3] !== 'list' || !process.permission ||
    ['net','fs.write','child','addons','worker'].some(name => process.permission.has(name)))
  throw Error('This resolver requires locked-down discovery mode');

const packages = new URL('../packages/', ref).href;
const dependencies = new Set(['colors/safe','ssim.js','yauzl','yazl','xml2js','get-stream','@zip.js/zip.js','commander']);
const local = specifier => ({url:new URL(specifier, import.meta.url).href, shortCircuit:true});
// Node's strip-only loader cannot erase parameter properties, decorators
// or value imports used only as TypeScript types. Compile those fixture
// helpers using the pinned test compiler, leaving original specs untouched.
const require = createRequire(import.meta.url);
registerHooks({
  load(url, context, next) {
    if (!(url.startsWith(ref + 'config/') || url.startsWith(packages)) || !url.endsWith('.ts'))
      return next(url, context);
    const ts = require('../bench/node_modules/typescript/lib/typescript.js');
    const {outputText} = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      fileName:url, compilerOptions:{target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.ESNext},
    });
    return {format:'module', source:outputText, shortCircuit:true};
  },
  resolve(specifier, context, next) {
    if (!context.parentURL?.startsWith(ref) && !context.parentURL?.startsWith(packages))
      return next(specifier, context);
    if (dependencies.has(specifier) || specifier.startsWith('@modelcontextprotocol/sdk/')) {
      const parentURL = new URL('./reference-deps/package.json', import.meta.url).href;
      return next(specifier === 'colors/safe' ? 'colors/safe.js' : specifier, {...context, parentURL});
    }
    if (specifier === 'playwright-test-plugin')
      return {url:ref + 'installation/playwright-test-plugin/index.ts', shortCircuit:true};
    if (specifier.startsWith('@protocol/')) specifier = packages + 'protocol/src/' + specifier.slice(10);
    if (specifier.startsWith('@injected/')) specifier = packages + 'injected/src/' + specifier.slice(10);
    if (/^@(isomorphic|utils)\//.test(specifier))
      specifier = packages + specifier.slice(1);
    if (/\/packages\/playwright-core\/lib\/coreBundle\.js$/.test(specifier))
      return local('../bench/node_modules/playwright-core/lib/coreBundle.js');
    if (specifier === 'debug') return local('./reference-debug.mjs');
    if (/^playwright-core\/lib\/(coreBundle|utilsBundle)$/.test(specifier))
      return local('../bench/node_modules/' + specifier + '.js');
    if (!specifier.startsWith('.') && !specifier.startsWith(packages)) return next(specifier, context);
    const url = new URL(specifier, context.parentURL);
    if (!url.href.startsWith(ref) && !url.href.startsWith(packages)) return next(specifier, context);
    if (url.href === packages + 'playwright-test') return local('../client/test.js');
    if (url.href === packages + 'playwright/lib/isomorphic') return local('../bench/node_modules/playwright/lib/isomorphic.js');
    if (url.href === ref + 'playwright-test/stable-test-runner') return local('./reference-stable.mjs');
    // Original MCP fixtures resolve their child entry points at import time.
    // The permission boundary above forbids executing those programs.
    if (url.href === packages + 'playwright-core/lib/entry/mcp.js')
      return local('../bench/node_modules/playwright-core/lib/entry/mcp.js');
    if (url.href === packages + 'playwright-test/cli.js')
      return local('../bench/node_modules/@playwright/test/cli.js');
    for (const suffix of ['.ts', '/index.ts']) {
      const file = new URL(url.href + suffix);
      if (existsSync(file)) return {url:file.href, shortCircuit:true};
    }
    return next(specifier, context);
  },
});
