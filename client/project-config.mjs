// Check a Playwright config before anything uses it. The wording follows Playwright.
import { existsSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { isRegExp } from 'node:util/types';
import { sourceMethods } from './snapshot-source.js';

const count = value => typeof value === 'number' && value >= 0;
const text = value => typeof value === 'string';
const flag = value => typeof value === 'boolean';
const pattern = value => text(value) || isRegExp(value);
const modes = ['all', 'changed', 'missing', 'none', 'default'], strategies = ['immediate', 'deferred', 'isolated'], output = ['always', 'never', 'failures-only'];

export function validateConfig(file, config) {
  const fail = message => { throw Error(relative(process.cwd(), file) + ': ' + message); };
  // A single value, or an entry of a list, has to pass.
  function check(owner, title, name, accepts, wanted, list = false) {
    const value = owner[name];
    if (value === undefined) return;
    if (list && Array.isArray(value)) value.forEach((item, i) => { if (!accepts(item)) fail(title + '.' + name + '[' + i + '] must be ' + wanted); });
    else if (!accepts(value)) fail(title + '.' + name + ' must be ' + wanted);
  }
  const object = value => Boolean(value) && typeof value === 'object';
  function project(value, title) {
    if (!object(value)) fail(title + ' must be an object');
    for (const name of ['name','outputDir','testDir']) check(value, title, name, text, 'a string');
    for (const name of ['repeatEach','timeout']) check(value, title, name, count, 'a non-negative number');
    if (Array.isArray(value.retries)) value.retries.forEach((entry, i) => {
      const place = title + '.retries[' + i + ']';
      if (!object(entry)) fail(place + ' must be an object');
      if (!count(entry.count)) fail(place + '.count must be a non-negative number');
      if (entry.condition !== undefined && !isRegExp(entry.condition)) fail(place + '.condition must be a RegExp');
    });
    else check(value, title, 'retries', count, 'a non-negative number or an array of { count, condition } objects');
    const {type} = value.expect?.toHaveScreenshot ?? {};
    if (type !== undefined && !['png','webp'].includes(type)) fail(title + '.expect.toHaveScreenshot.type must be one of "png" or "webp"');
    for (const name of ['testIgnore','testMatch']) check(value, title, name, pattern, 'a string or a RegExp', true);
    check(value, title, 'use', object, 'an object');
    check(value, title, 'ignoreSnapshots', flag, 'a boolean');
    if (typeof value.workers === 'number' && value.workers <= 0) fail(title + '.workers must be a positive number');
    if (text(value.workers) && !value.workers.endsWith('%')) fail(title + '.workers must be a number or percentage');
  }
  if (!object(config)) fail('Configuration file must export a single object');
  project(config, 'config');
  for (const name of ['forbidOnly','quiet']) check(config, 'config', name, flag, 'a boolean');
  for (const name of ['globalSetup','globalTeardown']) check(config, 'config', name, text, 'a string', true);
  for (const name of ['globalTimeout','maxFailures']) check(config, 'config', name, count, 'a non-negative number');
  for (const name of ['grep','grepInvert']) if (config[name] !== null) check(config, 'config', name, isRegExp, 'a RegExp', true);
  for (const [name, allowed] of [['preserveOutput', output], ['updateSnapshots', modes], ['retryStrategy', strategies], ['updateSourceMethod', sourceMethods]])
    check(config, 'config', name, value => allowed.includes(value),
      'one of ' + allowed.slice(0, -1).map(value => '"' + value + '"').join(', ') + ' or "' + allowed.at(-1) + '"');
  if (config.projects !== undefined) {
    if (!Array.isArray(config.projects)) fail('config.projects must be an array');
    config.projects.forEach((value, i) => project(value, 'config.projects[' + i + ']'));
  }
  if (Array.isArray(config.reporter)) config.reporter.forEach((item, i) => {
    if (!Array.isArray(item) || !item.length || item.length > 2 || !text(item[0]))
      fail('config.reporter[' + i + '] must be a tuple [name, optionalArgument]');
  });
  else check(config, 'config', 'reporter', text, 'a string');
  const {reportSlowTests:slow, shard, tsconfig} = config;
  if (slow !== undefined && slow !== null) {
    if (!object(slow)) fail('config.reportSlowTests must be an object');
    for (const name of ['max','threshold']) if (!count(slow[name])) fail('config.reportSlowTests.' + name + ' must be a non-negative number');
  }
  if (shard !== undefined && shard !== null) {
    if (!object(shard)) fail('config.shard must be an object');
    if (!Number.isInteger(shard.total) || shard.total < 1) fail('config.shard.total must be a positive number');
    if (!Number.isInteger(shard.current) || shard.current < 1 || shard.current > shard.total)
      fail('config.shard.current must be a positive number, not greater than config.shard.total');
  }
  check(config, 'config', 'tsconfig', text, 'a string');
  if (tsconfig !== undefined && !existsSync(resolve(dirname(file), tsconfig))) fail('config.tsconfig does not exist');
  for (const tag of [config.tag ?? []].flat())
    if (tag[0] !== '@') throw Error('Tag must start with "@" symbol, got "' + tag + '" instead.');
}

export function validateOptions(values) {
  for (const name of ['global-timeout','max-failures','repeat-each','retries','timeout']) {
    const value = values[name];
    if (value !== undefined && (!value.trim() || !Number.isFinite(Number(value)) || Number(value) < 0))
      throw Error('--' + name + ' must be a non-negative number');
  }
}

// How often a test may repeat after these errors. Rules with a condition need a matching message.
export function retryLimit(rules, errors) {
  return Math.max(0, ...rules.filter(({condition}) => !condition ||
    errors.some(error => new RegExp(condition.source, condition.flags).test(error?.message ?? String(error)))).map(({count}) => count));
}
export const retryRules = retries => typeof retries === 'number' ? [{count:retries}] :
  retries.map(({count, condition}) => ({count, condition:condition && {source:condition.source, flags:condition.flags}}));
export const maxRetries = rules => Math.max(0, ...rules.map(({count}) => count));
