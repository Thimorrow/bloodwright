// The spec replays calls on the pinned client to construct independent expected
// values. Only the locator parser itself comes from the recorder.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { compileFunction } from 'node:vm';
import ts from '../bench/node_modules/typescript/lib/typescript.js';
import { createRequire } from 'node:module';
import { locatorOrSelector } from '../client/recorder/parse-locator.js';

// The bundled generator probes the OS on import. Locked discovery only
// declares the tests, so defer loading it until a callback needs it.
const require = createRequire(import.meta.url);
const helper = name => (...args) => require('../bench/node_modules/playwright-core/lib/coreBundle.js').iso[name](...args);
const asLocators = helper('asLocators');
const parseSelector = helper('parseSelector');
const stringifySelector = helper('stringifySelector');
const escapeForAttributeSelector = helper('escapeForAttributeSelector');
const escapeForTextSelector = helper('escapeForTextSelector');
const isString = helper('isString');
const kAnyFrameSelector = 'internal:control=any-frame';
export const iso = {
  asLocators, kAnyFrameSelector, parseSelector, stringifySelector,
  unsafeLocatorOrSelectorAsSelector(language, text, testId) {
    return locatorOrSelector(text, language, testId);
  },
};

function fixture(path, imports) {
  const filename = resolve(globalThis.__dirname, '../../packages', path);
  const {outputText} = ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName:filename, compilerOptions:{module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022},
  });
  const result = {};
  compileFunction(outputText, ['exports', 'require'], {filename})(result, name => {
    if (!Object.hasOwn(imports, name)) throw Error('Unexpected locator fixture import ' + name);
    return imports[name];
  });
  return result;
}
const strings = {escapeForAttributeSelector, escapeForTextSelector};
const utils = fixture('isomorphic/locatorUtils.ts', {'./stringUtils':strings});
export const { getByAltTextSelector, getByLabelSelector, getByPlaceholderSelector, getByRoleSelector,
  getByTestIdSelector, getByTextSelector, getByTitleSelector } = utils;
export const { Locator, FrameLocator, setTestIdAttribute, testIdAttributeName } =
  fixture('playwright-core/src/client/locator.ts', {
    util:process.getBuiltinModule('util'), '@isomorphic/locatorUtils':utils, '@isomorphic/stringUtils':strings,
    '@isomorphic/rtti':{isString}, '@isomorphic/selectorParser':{parseSelector, stringifySelector, kAnyFrameSelector},
    // No browser operations or API instrumentation run on the null-frame oracle.
    './channelOwner':{apiCall:() => () => {}}, './elementHandle':{}, './jsHandle':{},
    './disposable':{}, './timeoutSettings':{}, '@isomorphic/time':{}, '@isomorphic/locatorGenerators':{},
  });
