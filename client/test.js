import assert from 'node:assert/strict';

export { chromium, firefox, webkit } from './index.js';

const root = { title: '', before: [], after: [] };
const scopes = [root];
export const registry = new Map();

export function test(title, callback) {
  const fullTitle = [...scopes.map(s => s.title), title].filter(Boolean).join(' › ');
  if (!title || typeof callback !== 'function' || registry.has(fullTitle))
    throw new Error('Empty, invalid or duplicate test: ' + fullTitle);
  registry.set(fullTitle, { callback, scopes: [...scopes] });
}
test.describe = (title, define) => {
  scopes.push({ title, before: [], after: [] });
  try {
    if (define()?.then) throw new Error('Use a synchronous describe callback');
  } finally { scopes.pop(); }
};
test.beforeEach = callback => scopes.at(-1).before.push(callback);
test.afterEach = callback => scopes.at(-1).after.push(callback);

export function expect(actual) {
  return {
    toBe: expected => assert.equal(actual, expected),
    toEqual: expected => assert.deepEqual(actual, expected),
    toContain: expected => assert.ok(actual.includes(expected)),
    toHaveText: expected => actual.expectText(expected),
    toHaveValue: expected => actual._expect('value', expected),
    toHaveCount: expected => actual._expect('count', String(expected)),
    toBeVisible: () => actual._expect('visible'),
    toBeHidden: () => actual._expect('hidden'),
    toBeChecked: () => actual._expect('checked'),
    toBeEnabled: () => actual._expect('enabled'),
    toBeDisabled: () => actual._expect('disabled'),
    async toHaveTitle(expected) { assert.equal(await actual.title(), expected); },
    async toHaveURL(expected) { assert.equal(await actual.urlAsync(), expected); },
  };
}
