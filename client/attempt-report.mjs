// Record what a test attempt did: its steps, their source and their attachments.
// Used by configured projects and by the upstream conformance adapter.
import { getCallSites, stripVTControlCharacters } from 'node:util';
import { fileURLToPath } from 'node:url';
import { realpathSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { retryRules } from './project-config.mjs';
import { recordPath } from './project-results.mjs';
import { selectTests } from './project-select.mjs';
import { declaredAnnotations, getActiveTestContext, runWithTestContext } from './test.js';

const localPath = name => name.startsWith('file:') ? fileURLToPath(name) : name;

// Find frames of the user. `own` decides by path which ones count.
export function userFrames(own) {
  const frames = stack => stack.split('\n').flatMap(line => {
    const match = /^\s+at (?:async )?(?:.*? \()?(.+?):(\d+):(\d+)\)?$/.exec(line);
    return match ? [{file:localPath(match[1]), line:Number(match[2]), column:Number(match[3])}] : [];
  }).filter(site => own(site.file));
  return {
    frames,
    // The nearest frame. A boxed step reports the caller of the function that declared it.
    location(stack, depth = 0) {
      if (!stack) return getCallSites(50, {sourceMap:true})
        .map(site => ({file:localPath(site.scriptName), line:site.lineNumber, column:site.columnNumber})).find(site => own(site.file));
      const sites = frames(stack);
      return sites[Math.min(depth, sites.length - 1)];
    },
  };
}

// Attachments which arrive during a step belong to it.
export function trackAttachments(info, onAttach) {
  Object.defineProperty(info.attachments, 'push', {configurable:true, writable:true, value(...items) {
    const step = getActiveTestContext()?.activeStep;
    if (step) (step.attachmentIndices ??= []).push(...items.map((_, n) => this.length + n));
    const length = Array.prototype.push.apply(this, items);
    onAttach?.(items, step);
    return length;
  }});
}

// Our own frames would use up the default limit.
function deepStack() {
  const limit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 30;
    return new Error().stack;
  } finally { Error.stackTraceLimit = limit; }
}

// Unique in a worker, whose attempts can share a trace.
let steps = 0;

// Hooks, fixtures, API calls, assertions and attachments as nested steps.
export function reportSteps(info, {location, frames}, serialize, isBoxed) {
  info._identifyStep = (record, category) =>
    Object.defineProperty(record, 'stepId', {configurable:true, value:category + '@' + (++steps)});
  // A null location marks a step of the runner itself.
  info._reportStep = (category, title, parent = info._phase, site) => {
    const record = {category, title, startTime:new Date()};
    if (category === 'fixture' && site && isBoxed?.(title)) record.boxed = true;
    const place = site === null || category === 'fixture' ? undefined : site ?? location();
    info._identifyStep(record, category);
    if (place) {
      record.location = place;
      const stack = site === undefined ? frames(deepStack()) : [];
      Object.defineProperty(record, 'stack', {configurable:true, value:stack.length ? [place, ...stack.slice(1)] : [place]});
    }
    (parent ? parent.steps ??= [] : info._steps).push(record);
    info._stepBoundary(record, 'begin', parent);
    return {record, end(error) {
      if (record.duration !== undefined) return;
      record.duration = Math.max(0, Date.now() - record.startTime.getTime());
      if (error) record.error = serialize(error);
      info._stepBoundary(record, 'end');
    }};
  };
  const attach = info.attach.bind(info);
  info._attachToStep = attach;
  info.attach = async (name, options) => {
    const context = getActiveTestContext();
    const step = info._reportStep('test.attach', 'Attach', context?.activeStep);
    step.record.title = 'Attach "' + name + '"';
    try {
      await runWithTestContext({...context, activeStep:step.record}, () => attach(name, options));
    } catch (error) { step.end(error); throw error; }
    finally { step.end(); }
  };
}

// Tags are declared, or part of a title.
export const allTags = (entry, tags = []) => [...tags, ...[...entry.scopes, entry].flatMap(item =>
  [...item.title?.match(/@\S+/g) ?? [], ...item.tags])];

// The suites and the test which carry .only, with their full title.
function focus(entry) {
  const path = [...entry.scopes, entry], title = end => path.slice(0, end).map(item => item.title).filter(Boolean);
  return path.flatMap((item, index) => item.only ? [{titles:title(index + 1), location:item.location}] : []);
}

// A reporter can leave a test out before the run.
export const excluded = (project, path, title) => Boolean(project.planned) && !Object.hasOwn(project.planned[path] ?? {}, title);

// The nearest describe block decides, otherwise the project.
export function entryRetries(project, entry) {
  const retries = entry.scopes.findLast(scope => scope.retries !== undefined)?.retries;
  return retries === undefined ? project.retryRules ?? retryRules(project.retries ?? 0) : retryRules(retries);
}

const allHooks = scope => Boolean(scope.beforeAll?.length || scope.afterAll?.length);

// Record every registered test and return the titles which run.
export function writeCatalogs(project, modules) {
  return selectTests(project, modules).map(({path, matched, titles}, i) => {
    titles = titles.filter(title => !excluded(project, path, title));
    const order = new Map(titles.map((title, index) => [title, index]));
    const catalog = Object.create(null);
    for (const [title, entry] of modules[i].entries) {
      catalog[title] = {
        title:entry.title, location:entry.location,
        groups:entry.scopes.filter(s => s.title).map(s => ({title:s.title, location:s.location, mode:s.mode ?? undefined, hooks:allHooks(s)})),
        mode:entry.scopes.find(s => !s.title)?.mode ?? undefined, hooks:entry.scopes.some(s => !s.title && allHooks(s)), only:matched.has(title) ? focus(entry) : [],
        tags:allTags(entry, project.config?.tags), annotations:declaredAnnotations(entry, path),
        parallel:entry.scopes.findLast(s => s.mode)?.mode === 'parallel',
        selected:order.has(title), retryRules:entryRetries(project, entry),
      };
    }
    writeFileSync(recordPath(project.resultsDir, path), JSON.stringify(catalog));
    return {path, titles, focused:Object.values(catalog).some(item => item.only.length)};
  });
}

// The failure summary Playwright leaves in the attempt's output directory.
export function errorContext(info, location, diagnostic) {
  const real = p => { try { return realpathSync(p); } catch { return p; } };
  return ['# Instructions', '', 'A Playwright test failed.', 'Explain the cause briefly and suggest a fix with a code example if possible.', '', '# Test info', '', '- Name: ' + info.titlePath.join(' >> '),
    '- Location: ' + relative(real(process.cwd()), real(info.file)) + (location ? ':' + location.line + ':' + location.column : ''),
    '', '# Error details', '', '```', stripVTControlCharacters(diagnostic), '```', '',
    ...(info._failureSnapshot ? ['# Page snapshot', '', '```yaml', info._failureSnapshot, '```', ''] : [])].join('\n');
}

// Playwright reports its own deadlines without an error class.
export function plainTimeout(data) {
  const prefix = /^Error: (?=Test timeout of |"[\w.]+" (?:hook|modifier) timeout of |Fixture ".+" timeout of |Tearing down ")/;
  return {...data, ...(data.message && {message:data.message.replace(prefix, '')}),
    ...(data.stack && {stack:data.stack.replace(prefix, '').replace(/^(\s+at )async /gm, '$1').replace(/^(\s+at )<anonymous> \((.+)\)$/gm, '$1$2')})};
}
