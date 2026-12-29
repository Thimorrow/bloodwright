// Record what a test attempt did: its steps, their source and their attachments.
// Used by configured projects and by the upstream conformance adapter.
import { getCallSites } from 'node:util';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { recordPath } from './project-results.mjs';
import { declaredAnnotations, getActiveTestContext, listTitles, runWithTestContext } from './test.js';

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
      const stack = site === undefined ? frames(new Error().stack) : [];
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

export function matchesFilters(project, path) {
  const matchers = Object.fromEntries(Object.entries(project.filters).map(([key, patterns]) =>
    [key, patterns.map(([source, flags]) => new RegExp(source, flags))]));
  const positions = project.locations?.[path];
  const matches = (patterns, text) => patterns.some(re => { re.lastIndex = 0; return re.test(text); });
  return entry => {
    if (positions && !positions.some(({line, column}) => [...entry.scopes, entry].some(item =>
      item.location?.line === line && (!column || item.location.column === column)))) return false;
    const text = [project.name, relative(project.testDir, path), ...entry.scopes.map(s => s.title),
      entry.title, ...entry.scopes.flatMap(s => s.tags), ...entry.tags].filter(Boolean).join(' ');
    return (!matchers.include.length || matches(matchers.include, text)) && !matches(matchers.exclude, text) &&
      (!matchers.cli.length || matches(matchers.cli, text)) && !matches(matchers.invert, text);
  };
}

export function writeCatalog(project, path, registry) {
  const matches = matchesFilters(project, path), focused = new Set(listTitles());
  const catalog = Object.create(null);
  for (const [title, entry] of registry) {
    catalog[title] = {
      title:entry.title, location:entry.location,
      groups:entry.scopes.filter(s => s.title).map(s => ({title:s.title, location:s.location})),
      tags:allTags(entry, project.config?.tags), annotations:declaredAnnotations(entry, path),
      parallel:entry.scopes.findLast(s => s.mode)?.mode === 'parallel',
      selected:focused.has(title) && matches(entry),
    };
  }
  writeFileSync(recordPath(project.resultsDir, path), JSON.stringify(catalog));
}
