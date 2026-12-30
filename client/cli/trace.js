// Standalone trace inspection CLI (`playwright-cli trace <subcommand>`).
// Reads both Playwright and Bloodwright `.zip` traces and `.trace` files
// directly without executing the upstream Playwright runtime.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import * as engines from '../index.js';
import { ZipArchive } from '../har-zip.js';
import { bindArguments, commands, parseArgv } from './commands.js';
import { resolveConfig } from './config.js';
import { root } from './registry.js';
import { errorText, Response } from './response.js';
import { Session } from './session.js';
import { tools, withoutPage } from './tools.js';

const CLI_OUTPUT_DIR = '.playwright-cli';
const TRACE_DIR = join(CLI_OUTPUT_DIR, 'trace');
const MAX_ZIP_ENTRY_BYTES = 256 * 1024 * 1024;
const ACTION_PHASES = ['before', 'action', 'after'];

const CONFIGURATION_METHODS = new Set([
  'AndroidDevice.shell',
  'APIRequestContext.addCookies',
  'APIRequestContext.clearCookies',
  'APIRequestContext.storageState',
  'Browser.newBrowserCDPSession',
  'Browser.startTracing',
  'Browser.stopTracing',
  'BrowserContext.addCookies',
  'BrowserContext.addInitScript',
  'BrowserContext.clearCookies',
  'BrowserContext.clearPermissions',
  'BrowserContext.exposeBinding',
  'BrowserContext.grantPermissions',
  'BrowserContext.setExtraHTTPHeaders',
  'BrowserContext.setGeolocation',
  'BrowserContext.setHTTPCredentials',
  'BrowserContext.setStorageState',
  'BrowserContext.storageState',
  'BrowserContext.newCDPSession',
  'BrowserContext.setTestIdAttributeName',
  'BrowserContext.updateSubscription',
  'Page.setViewportSize',
  'Page.setExtraHTTPHeaders',
  'Page.setDefaultTimeoutNoReply',
  'Page.setDefaultNavigationTimeoutNoReply',
  'Page.addInitScript',
  'Page.exposeBinding',
  'Tracing.tracingStart',
  'Tracing.tracingStartChunk',
  'Tracing.tracingStop',
  'Tracing.tracingStopChunk',
  'Tracing.tracingGroup',
  'Tracing.tracingGroupEnd',
]);

const METHOD_TITLES = {
  goto: 'Navigate',
  click: 'Click',
  dblclick: 'Double click',
  fill: 'Fill',
  type: 'Type',
  press: 'Press',
  hover: 'Hover',
  check: 'Check',
  uncheck: 'Uncheck',
  selectOption: 'Select option',
  setInputFiles: 'Set input files',
  focus: 'Focus',
  blur: 'Blur',
  dragAndDrop: 'Drag and drop',
  evaluateExpression: 'Evaluate',
  evalOnSelector: 'Evaluate',
  evalOnSelectorAll: 'Evaluate',
  waitForSelector: 'Wait for selector',
  waitForLoadState: 'Wait for load state',
  waitForURL: 'Wait for URL',
  waitForNavigation: 'Wait for navigation',
  waitForFunction: 'Wait for function',
  waitForTimeout: 'Wait for timeout',
  newPage: 'Create page',
  close: 'Close',
  reload: 'Reload',
  goBack: 'Go back',
  goForward: 'Go forward',
  screenshot: 'Screenshot',
  setContent: 'Set content',
  addInitScript: 'Add init script',
  route: 'Route',
  unroute: 'Unroute',
  expect: 'Expect',
  step: 'Step',
  textContent: 'Get text content',
  innerText: 'Get inner text',
  innerHTML: 'Get inner HTML',
  getAttribute: 'Get attribute',
  inputValue: 'Get input value',
  isVisible: 'Is visible',
  isEnabled: 'Is enabled',
  isChecked: 'Is checked',
  queryCount: 'Query count',
  ariaSnapshot: 'Aria snapshot',
};

const ALLOWED_META_HTTP_EQUIV = new Set(['content-type', 'default-style', 'x-ua-compatible']);
const ALLOWED_LINK_RELS = new Set(['stylesheet', 'icon', 'shortcut icon', 'apple-touch-icon', 'mask-icon', 'manifest']);
const VOID_TAGS = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR']);

// ---- safe paths & formatting ----

export function resolveWithinRoot(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.includes('\0')) return undefined;
  if (relPath.includes('\\') || /^[a-zA-Z]:/.test(relPath) || isAbsolute(relPath)) return undefined;
  const base = resolve(rootDir);
  const target = resolve(base, relPath);
  if (target === base || !target.startsWith(base + sep)) return undefined;
  return target;
}

export function msToString(ms) {
  if (typeof ms !== 'number' || ms < 0 || !Number.isFinite(ms)) return '-';
  if (ms === 0) return '0ms';
  if (ms < 1000) return ms.toFixed(0) + 'ms';
  const seconds = ms / 1000;
  if (seconds < 60) return seconds.toFixed(1) + 's';
  const minutes = seconds / 60;
  if (minutes < 60) return minutes.toFixed(1) + 'm';
  return (minutes / 60).toFixed(1) + 'h';
}

export function bytesToString(bytes) {
  if (typeof bytes !== 'number' || bytes < 0 || !Number.isFinite(bytes)) return '-';
  if (bytes === 0) return '0';
  if (bytes < 1000) return bytes.toFixed(0);
  const kb = bytes / 1024;
  if (kb < 1000) return kb.toFixed(1) + 'K';
  const mb = kb / 1024;
  if (mb < 1000) return mb.toFixed(1) + 'M';
  return (mb / 1024).toFixed(1) + 'G';
}

export function formatTimestamp(ms, base) {
  const relativeMs = (typeof ms === 'number' ? ms : 0) - (typeof base === 'number' ? base : 0);
  if (relativeMs < 0 || !Number.isFinite(relativeMs)) return '0:00.000';
  const totalMs = Math.floor(relativeMs);
  const minutes = Math.floor(totalMs / 60000);
  const seconds = Math.floor((totalMs % 60000) / 1000);
  const millis = totalMs % 1000;
  return `${minutes}:${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function stdioText(event) {
  if (event.base64) return Buffer.from(event.base64, 'base64').toString('utf8').trim();
  return event.text?.trim() ?? '';
}

function formatUrlParam(url) {
  if (typeof url !== 'string') return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'data:') return parsed.protocol;
    if (['about:', 'chrome:', 'edge:'].includes(parsed.protocol)) return url;
    return parsed.host + parsed.pathname + parsed.search;
  } catch {
    return url;
  }
}

function formatSelectorParam(selector) {
  if (typeof selector !== 'string') return undefined;
  const cleaned = selector.replace(/ >> /g, ' ').replaceAll('\n', '\\n');
  return cleaned.length > 80 ? cleaned.slice(0, 77) + '…' : cleaned;
}

function isConfigurationAction(action) {
  if (action.group === 'configuration') return true;
  if (CONFIGURATION_METHODS.has(`${action.class}.${action.method}`)) return true;
  return false;
}

function interpolateTemplate(template, params) {
  return String(template).replace(/\{([^}]+)\}/g, (match, spec) => {
    for (const key of spec.split('|')) {
      const parts = key.split('.');
      let value = params;
      for (const part of parts) {
        if (value === null || typeof value !== 'object') { value = undefined; break; }
        value = value[part];
      }
      if (value === undefined) continue;
      if (key === 'url') return formatUrlParam(value) ?? match;
      if (key === 'selector' || key.endsWith('.selector')) return formatSelectorParam(value) ?? match;
      return String(value).replaceAll('\n', '\\n');
    }
    return match;
  });
}

export function actionTitle(action) {
  if (action.title) return interpolateTemplate(action.title, action.params || {});
  const key = METHOD_TITLES[action.method];
  if (key) {
    if (action.method === 'step' && action.params?.title) return String(action.params.title);
    if (action.method === 'expect' && action.params?.title) return String(action.params.title);
    return key;
  }
  return action.class ? `${action.class}.${action.method}` : String(action.method || 'action');
}

export function actionSubtitle(action) {
  if (action.subtitle) return interpolateTemplate(action.subtitle, action.params || {});
  const params = action.params || {};
  if (action.method === 'goto' && params.url !== undefined && !String(action.title || '').includes('{url}'))
    return formatUrlParam(params.url);
  if (params.selector !== undefined && !String(action.title || '').includes('selector}'))
    return formatSelectorParam(params.selector);
  if (action.method === 'press' && params.key !== undefined) return String(params.key);
  return undefined;
}

export function actionFullTitle(action) {
  const title = actionTitle(action);
  const subtitle = actionSubtitle(action);
  return subtitle ? `${title} ${subtitle}` : title;
}

function formatParamValue(value) {
  if (value === undefined || value === null) return String(value);
  if (typeof value === 'string') return `"${value}"`;
  if (typeof value !== 'object') return String(value);
  if (value.guid) return '<handle>';
  return JSON.stringify(value).slice(0, 1000);
}

function formatRouteStatus(resource) {
  const res = resource.response || {};
  if (resource._wasAborted || res._wasAborted) return 'aborted';
  if (resource._wasContinued || res._wasContinued) return 'continued';
  if (resource._wasFulfilled || res._wasFulfilled) return 'fulfilled';
  if (resource._apiRequestRef || res._apiRequestRef) return 'api';
  return '';
}

export function isFailedRequest(resource) {
  const status = resource.response?.status ?? 0;
  const failure = resource.response?._failureText ?? resource._failureText;
  return status >= 400 || status <= 0 || !!failure;
}

function removeHash(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return url;
  }
}

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeAttr(text) {
  return escapeHtml(text).replaceAll('"', '&quot;');
}

function safeTagName(name) {
  return /^[A-Za-z][A-Za-z0-9:-]*$/.test(name) ? name : '';
}

function safeAttrName(name) {
  return /^[A-Za-z_:@][A-Za-z0-9_.:-]*$/.test(name) ? name : '';
}

function resolveResourceRelPath(entry) {
  if (!entry) return undefined;
  if (entry._file) return entry._file;
  if (entry.file) return entry.file;
  const sha = entry._sha1 || entry.sha1;
  if (sha) return join('resources', sha);
  return undefined;
}

// ---- trace archive extraction & parsing ----

function parseJsonl(text) {
  const items = [];
  items.unreadable = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try { items.push(JSON.parse(line)); } catch { items.unreadable++; }
  }
  return items;
}

async function extractTraceZip(zipPath, outDir) {
  const archive = await ZipArchive.open(zipPath);
  for (const name of archive.names()) {
    const target = resolveWithinRoot(outDir, name);
    if (!target) throw new Error(`Trace entry '${name}' escapes output directory`);
    if (name.endsWith('/')) {
      await mkdir(target, { recursive: true });
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    const data = await archive.read(name, MAX_ZIP_ENTRY_BYTES);
    await writeFile(target, data);
  }
}

function traceDirPath(cwd) {
  return join(cwd, TRACE_DIR);
}

function ensureTraceOpen(cwd) {
  const dir = traceDirPath(cwd);
  if (!existsSync(dir))
    throw new Error(`No trace opened. Run 'npx playwright trace open <file>' first.`);
  return dir;
}

export async function closeTrace(cwd = process.cwd()) {
  const dir = traceDirPath(cwd);
  if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
}

export async function openTrace(traceFile, cwd = process.cwd()) {
  const filePath = resolve(cwd, traceFile);
  if (!existsSync(filePath)) throw new Error(`Trace file not found: ${filePath}`);
  await closeTrace(cwd);
  const dir = traceDirPath(cwd);
  await mkdir(dir, { recursive: true });
  if (filePath.endsWith('.zip')) {
    try {
      await extractTraceZip(filePath, dir);
    } catch (error) {
      await closeTrace(cwd);
      throw error;
    }
  } else {
    await writeFile(join(dir, '.link'), filePath, 'utf8');
  }
}

function findTraceGroups(dir, specificTraceFile) {
  if (specificTraceFile) {
    const stem = specificTraceFile.replace(/\.trace$/, '');
    const networkFile = stem + '.network';
    const stacksFile = stem + '.stacks';
    return [{
      traceFile: specificTraceFile,
      networkFile: existsSync(join(dir, networkFile)) ? networkFile : undefined,
      stacksFile: existsSync(join(dir, stacksFile)) ? stacksFile : undefined,
    }];
  }
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const traceFiles = names.filter(n => n.endsWith('.trace')).sort();
  return traceFiles.map(traceFile => {
    const stem = traceFile.replace(/\.trace$/, '');
    const networkFile = stem + '.network';
    const stacksFile = stem + '.stacks';
    return {
      traceFile,
      networkFile: names.includes(networkFile) ? networkFile : undefined,
      stacksFile: names.includes(stacksFile) ? stacksFile : undefined,
    };
  });
}

function parseStacksFile(text) {
  try {
    const data = JSON.parse(text);
    const files = Array.isArray(data.files) ? data.files : [];
    const stacks = Array.isArray(data.stacks) ? data.stacks : [];
    const map = new Map();
    for (const entry of stacks) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [id, frames] = entry;
      const resolved = (Array.isArray(frames) ? frames : []).map(frame => {
        const [fileIdx, line, column, name] = frame;
        return {
          file: files[fileIdx] ?? '',
          line: line ?? 0,
          column: column ?? 0,
          ...(name ? { function: name } : {}),
        };
      });
      map.set(id, resolved);
    }
    return map;
  } catch {
    return new Map();
  }
}

// Traces of one archive can use different monotonic clocks. Returns what to
// add to the times of a trace so that they match those of the first one.
function clockShift(header, reference) {
  if (typeof header?.monotonicTime !== 'number' || typeof reference?.monotonicTime !== 'number' ||
      !header.wallTime || !reference.wallTime) return 0;
  const shift = header.wallTime - header.monotonicTime - (reference.wallTime - reference.monotonicTime);
  // The wall clock has millisecond precision. Leave traces of one clock alone.
  return Math.abs(shift) < 1000 ? 0 : shift;
}

function shiftTimes(event, shift) {
  if (!shift || !event || typeof event !== 'object') return;
  for (const target of [event, event.snapshot]) {
    for (const key of ['monotonicTime', 'startTime', 'endTime', 'time', 'timestamp', '_monotonicTime']) {
      // The time of a network entry is its duration.
      if (typeof target?.[key] === 'number' && !(target === event.snapshot && key === 'time') && target[key] !== -1) target[key] += shift;
    }
  }
}

function buildActionTree(actions) {
  const itemMap = new Map();
  const rootItem = { action: undefined, children: [] };
  for (const action of actions) {
    itemMap.set(action.callId, { action, children: [] });
  }
  for (const action of actions) {
    const item = itemMap.get(action.callId);
    const parent = action.parentId ? itemMap.get(action.parentId) : undefined;
    (parent ?? rootItem).children.push(item);
  }
  const sortChildren = node => {
    node.children.sort((a, b) => (a.action.startTime ?? 0) - (b.action.startTime ?? 0));
    for (const child of node.children) sortChildren(child);
  };
  sortChildren(rootItem);
  return { rootItem, itemMap };
}

function buildOrdinalMap(actions) {
  const visible = actions.filter(a => !isConfigurationAction(a));
  const { rootItem } = buildActionTree(visible);
  const ordinalToCallId = new Map();
  const callIdToOrdinal = new Map();
  let ordinal = 1;
  const visit = item => {
    ordinalToCallId.set(ordinal, item.action.callId);
    callIdToOrdinal.set(item.action.callId, ordinal);
    ordinal++;
    for (const child of item.children) visit(child);
  };
  for (const child of rootItem.children) visit(child);
  return { ordinalToCallId, callIdToOrdinal };
}

export async function loadTrace(cwd = process.cwd()) {
  const openDir = ensureTraceOpen(cwd);
  const linkPath = join(openDir, '.link');
  let traceUri = openDir;
  let specificTraceFile;
  if (existsSync(linkPath)) {
    const linked = readFileSync(linkPath, 'utf8').trim();
    traceUri = dirname(linked);
    specificTraceFile = basename(linked);
  }

  const groups = findTraceGroups(traceUri, specificTraceFile);
  let browserName = '';
  let platform = '';
  let playwrightVersion = '';
  let title = '';
  let wallTime = 0;
  let options = {};
  let startTime = Infinity;
  let endTime = -Infinity;
  let hasStepData = false;
  let reference;
  let unreadableLines = 0;

  const actionsMap = new Map();
  const actionsList = [];
  const events = [];
  const errors = [];
  const stdio = [];
  const resources = [];
  const snapshots = [];
  const screencastFrames = [];
  const pages = new Set();
  const snapshotByCallAndPhase = new Map();
  const resourceOverrides = new Map();

  const noteTime = value => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    if (value < startTime) startTime = value;
    if (value > endTime) endTime = value;
  };

  for (const group of groups) {
    const stacks = group.stacksFile
      ? parseStacksFile(await readFile(join(traceUri, group.stacksFile), 'utf8'))
      : new Map();
    const traceEvents = parseJsonl(await readFile(join(traceUri, group.traceFile), 'utf8'));
    unreadableLines += traceEvents.unreadable;
    const header = traceEvents.find(event => event?.type === 'context-options');
    reference ??= header && { wallTime: header.wallTime, monotonicTime: header.monotonicTime };
    const shift = clockShift(header, reference);

    for (const event of traceEvents) {
      shiftTimes(event, shift);
      if (!event || typeof event !== 'object') continue;
      if (event.type === 'context-options') {
        if (!browserName && event.browserName) browserName = event.browserName;
        if (!platform && event.platform) platform = event.platform;
        if (!playwrightVersion && event.playwrightVersion) playwrightVersion = event.playwrightVersion;
        if (!title && event.title) title = event.title;
        if (!wallTime && event.wallTime) wallTime = event.wallTime;
        if (event.options && typeof event.options === 'object') options = { ...options, ...event.options };
        if (event.origin === 'testRunner') hasStepData = true;
        if (typeof event.monotonicTime === 'number') noteTime(event.monotonicTime);
      } else if (event.type === 'before') {
        const stack = event.stack ?? stacks.get(event.stackId ?? event.callId);
        const action = {
          callId: event.callId,
          parentId: event.parentId,
          pageId: event.pageId,
          class: event.class || '',
          method: event.method || '',
          params: event.params || {},
          title: event.title,
          subtitle: event.subtitle,
          group: event.group,
          startTime: event.startTime ?? 0,
          endTime: 0,
          log: [],
          stack,
          result: undefined,
          error: undefined,
          attachments: undefined,
          beforeSnapshot: event.beforeSnapshot,
          inputSnapshot: event.inputSnapshot,
          afterSnapshot: event.afterSnapshot,
        };
        if (event.pageId) pages.add(event.pageId);
        noteTime(action.startTime);
        actionsMap.set(action.callId, action);
        actionsList.push(action);
      } else if (event.type === 'input') {
        const action = actionsMap.get(event.callId);
        if (action && event.inputSnapshot) action.inputSnapshot = event.inputSnapshot;
      } else if (event.type === 'log') {
        const action = actionsMap.get(event.callId);
        if (action) {
          action.log.push({ time: event.time ?? -1, message: event.message ?? '' });
        }
        if (typeof event.time === 'number' && event.time >= 0) noteTime(event.time);
      } else if (event.type === 'after') {
        const action = actionsMap.get(event.callId);
        if (action) {
          if (typeof event.endTime === 'number') action.endTime = event.endTime;
          if (event.error) action.error = event.error;
          if (event.result) action.result = event.result;
          if (event.attachments) action.attachments = event.attachments;
          if (event.afterSnapshot) action.afterSnapshot = event.afterSnapshot;
          if (event.title && !action.title) action.title = event.title;
        }
        if (typeof event.endTime === 'number') noteTime(event.endTime);
      } else if (event.type === 'error') {
        errors.push(event);
      } else if (event.type === 'console') {
        events.push(event);
        noteTime(event.time);
      } else if (event.type === 'event') {
        events.push(event);
        if (event.pageId) pages.add(event.pageId);
        if (event.method === 'pageError' || event.class === 'Page') {
          if (event.params?.pageId) pages.add(event.params.pageId);
        }
        noteTime(event.time);
      } else if (event.type === 'stdout' || event.type === 'stderr') {
        stdio.push(event);
        noteTime(event.timestamp);
      } else if (event.type === 'screencast-frame') {
        if (event.pageId) pages.add(event.pageId);
        screencastFrames.push(event);
        noteTime(event.timestamp);
      } else if (event.type === 'frame-snapshot') {
        const snapshot = event.snapshot;
        if (!snapshot) continue;
        if (snapshot.pageId) pages.add(snapshot.pageId);
        snapshots.push(snapshot);
        if (snapshot.resourceOverrides) {
          for (const override of snapshot.resourceOverrides) {
            if (override.url && override.sha1)
              resourceOverrides.set(removeHash(override.url), override);
          }
        }
        noteTime(snapshot.timestamp);
      } else if (event.type === 'resource-snapshot') {
        if (event.snapshot) {
          resources.push(event.snapshot);
          if (event.snapshot.pageref) pages.add(event.snapshot.pageref);
          if (typeof event.snapshot._monotonicTime === 'number') {
            noteTime(event.snapshot._monotonicTime);
            if (typeof event.snapshot.time === 'number' && event.snapshot.time > 0)
              noteTime(event.snapshot._monotonicTime + event.snapshot.time);
          }
        }
      }
    }

    if (group.networkFile) {
      const networkEvents = parseJsonl(await readFile(join(traceUri, group.networkFile), 'utf8'));
      unreadableLines += networkEvents.unreadable;
      for (const event of networkEvents) {
        shiftTimes(event, shift);
        if (event?.type === 'resource-snapshot' && event.snapshot) {
          resources.push(event.snapshot);
          if (event.snapshot.pageref) pages.add(event.snapshot.pageref);
          if (typeof event.snapshot._monotonicTime === 'number') {
            noteTime(event.snapshot._monotonicTime);
            if (typeof event.snapshot.time === 'number' && event.snapshot.time > 0)
              noteTime(event.snapshot._monotonicTime + event.snapshot.time);
          }
        }
      }
    }
  }

  if (startTime === Infinity) startTime = 0;
  if (endTime === -Infinity) endTime = startTime;

  // The runner lists browser actions among its steps. Both carry the same identifier.
  const browserActions = new Map(actionsList.filter(action => action.class !== 'Test').map(action => [action.callId, action]));
  const kept = actionsList.filter(action => {
    const twin = action.class === 'Test' && browserActions.get(action.callId);
    if (!twin) return true;
    if (!twin.stack?.length && action.stack?.length) twin.stack = action.stack;
    for (const key of ['parentId', 'error', 'attachments']) twin[key] ??= action[key];
    return false;
  });
  actionsList.length = 0;
  for (const action of kept) actionsList.push(action);

  // Map snapshotName -> snapshot index for fast phase lookup.
  // Keep the first (main frame) snapshot when multiple frames share a phase,
  // or prefer `isMainFrame: true` if explicitly marked.
  const snapshotIndexByName = new Map();
  const setCallPhase = (callId, phase, idx) => {
    const key = `${callId}\0${phase}`;
    const prev = snapshotByCallAndPhase.get(key);
    if (prev === undefined || (snapshots[idx].isMainFrame && !snapshots[prev].isMainFrame)) {
      snapshotByCallAndPhase.set(key, idx);
    }
  };
  for (let i = 0; i < snapshots.length; i++) {
    const snap = snapshots[i];
    if (snap.snapshotName) {
      const prev = snapshotIndexByName.get(snap.snapshotName);
      if (prev === undefined || (snap.isMainFrame && !snapshots[prev].isMainFrame))
        snapshotIndexByName.set(snap.snapshotName, i);
    }
    if (snap.callId && snap.snapshotName) {
      for (const phase of ACTION_PHASES) {
        if (snap.snapshotName.startsWith(phase + '@')) {
          setCallPhase(snap.callId, phase, i);
        }
      }
    }
    if (snap.callId && snap.phase && ACTION_PHASES.includes(snap.phase)) {
      setCallPhase(snap.callId, snap.phase, i);
    }
  }
  // Link explicit beforeSnapshot / inputSnapshot / afterSnapshot references from actions.
  for (const action of actionsList) {
    if (action.beforeSnapshot && snapshotIndexByName.has(action.beforeSnapshot))
      setCallPhase(action.callId, 'before', snapshotIndexByName.get(action.beforeSnapshot));
    if (action.inputSnapshot && snapshotIndexByName.has(action.inputSnapshot))
      setCallPhase(action.callId, 'action', snapshotIndexByName.get(action.inputSnapshot));
    if (action.afterSnapshot && snapshotIndexByName.has(action.afterSnapshot))
      setCallPhase(action.callId, 'after', snapshotIndexByName.get(action.afterSnapshot));
  }

  // Fallback page count from resource snapshots or actions if no explicit pageId.
  if (pages.size === 0 && (actionsList.length > 0 || resources.length > 0)) pages.add('page@0');

  const attachments = actionsList.flatMap(action =>
    (action.attachments || []).map(att => ({ ...att, callId: action.callId, traceUri })));

  // The test runner reports complete messages, a browser action only its outcome.
  const reported = errors.filter(error => error.message);
  const errorDescriptors = hasStepData && reported.length ? reported.map(({message, stack}) => ({message, stack})) : actionsList
    .filter(action => !!action.error)
    .map(action => ({
      action,
      message: action.error.message || String(action.error.name || 'Error'),
      stack: action.stack,
    }));

  const ordinals = buildOrdinalMap(actionsList);

  const model = {
    traceUri,
    browserName,
    platform,
    playwrightVersion,
    title,
    wallTime,
    options,
    startTime,
    endTime,
    hasStepData,
    unreadableLines,
    actions: actionsList,
    events,
    stdio,
    resources,
    snapshots,
    screencastFrames,
    pages: [...pages],
    attachments,
    errorDescriptors,
    resourceOverrides,
    snapshotIndexForCall(callId, phase) {
      return snapshotByCallAndPhase.get(`${callId}\0${phase}`);
    },
    hasSnapshotForCall(callId, phase) {
      return snapshotByCallAndPhase.has(`${callId}\0${phase}`);
    },
  };

  return {
    model,
    ordinalToCallId: ordinals.ordinalToCallId,
    callIdToOrdinal: ordinals.callIdToOrdinal,
    resolveActionId(actionId) {
      if (/^\d+$/.test(String(actionId))) {
        const callId = ordinals.ordinalToCallId.get(parseInt(actionId, 10));
        if (callId) return actionsMap.get(callId);
      }
      return actionsMap.get(actionId);
    },
    async readResource(relPath) {
      const target = resolveWithinRoot(traceUri, relPath);
      if (!target || !existsSync(target)) return undefined;
      return readFile(target);
    },
  };
}

// ---- collectors (shared between text, json and summary) ----

function filterActions(actions, { grep, errorsOnly } = {}) {
  let result = actions.filter(a => !isConfigurationAction(a));
  if (grep) {
    const pattern = new RegExp(grep, 'i');
    result = result.filter(a => pattern.test(actionFullTitle(a)));
  }
  if (errorsOnly) result = result.filter(a => !!a.error);
  return result;
}

export function collectTraceActions(trace, options = {}) {
  return filterActions(trace.model.actions, options)
    .map(action => ({
      ordinal: trace.callIdToOrdinal.get(action.callId),
      callId: action.callId,
      startTime: action.startTime - trace.model.startTime,
      duration: action.endTime ? action.endTime - action.startTime : null,
      title: actionFullTitle(action),
      status: action.error ? 'failed' : 'passed',
      error: action.error?.message ?? null,
    }))
    .filter(item => item.ordinal !== undefined)
    .sort((a, b) => a.ordinal - b.ordinal);
}

export function collectTraceErrors(trace) {
  const errors = trace.model.errorDescriptors.map(error => {
    const frame = error.stack?.[0];
    const entry = {
      type: 'assertion',
      message: error.message,
      location: frame ? `${frame.file}:${frame.line}:${frame.column}` : null,
    };
    if (error.stack !== undefined) entry.stack = error.stack;
    return entry;
  });
  for (const event of trace.model.events) {
    if (event.type === 'console' && event.messageType === 'error') {
      errors.push({
        type: 'console',
        message: event.text,
        location: event.location?.url ? `${event.location.url}:${event.location.lineNumber}` : null,
      });
    } else if (event.type === 'event' && event.method === 'pageError') {
      const err = event.params?.error;
      const entry = {
        type: 'pageError',
        message: err?.error?.message || String(err?.value || ''),
        location: null,
      };
      if (err?.error?.stack !== undefined) entry.stack = err.error.stack;
      errors.push(entry);
    }
  }
  for (const event of trace.model.stdio) {
    if (event.type === 'stderr') {
      const text = stdioText(event);
      if (text) errors.push({ type: 'stderr', message: text, location: null });
    }
  }
  return errors;
}

export function closestScreenshotForAction(trace, action) {
  const { screencastFrames, snapshots } = trace.model;
  if (!screencastFrames.length) return undefined;
  let targetSnap;
  for (const phase of ACTION_PHASES) {
    const idx = trace.model.snapshotIndexForCall(action.callId, phase);
    if (idx !== undefined) { targetSnap = snapshots[idx]; break; }
  }
  const samePage = targetSnap?.pageId || action.pageId
    ? screencastFrames.filter(f => f.pageId === (targetSnap?.pageId || action.pageId))
    : [];
  const pool = samePage.length ? samePage : screencastFrames;
  const useWall = targetSnap?.wallTime && pool[0]?.frameSwapWallTime;
  const metric = frame => useWall ? frame.frameSwapWallTime : frame.timestamp;
  const target = useWall
    ? targetSnap.wallTime
    : (targetSnap?.timestamp ?? action.endTime ?? action.startTime);
  let best;
  let bestDist = Infinity;
  for (const frame of pool) {
    const dist = Math.abs(metric(frame) - target);
    if (dist <= bestDist) {
      bestDist = dist;
      best = frame;
    }
  }
  return best?.file;
}

// ---- snapshot HTML renderer & loopback replay server ----

function findChildFrameSnapshot(snapshots, parentSnap, srcUrl) {
  if (!srcUrl) return undefined;
  // Recorded frame IDs are local to the page and the action phase. In
  // particular, unrelated srcdoc frames all have the same document URL.
  const recorded = /^\/snapshot\/([^/?#]+)$/.exec(srcUrl);
  if (recorded) {
    const index = snapshots.findIndex(child => child.frameId === recorded[1] &&
      child.frameId !== parentSnap.frameId && child.isMainFrame !== true &&
      child.pageId === parentSnap.pageId && child.callId === parentSnap.callId &&
      child.phase === parentSnap.phase && child.snapshotName === parentSnap.snapshotName);
    return index < 0 ? undefined : index;
  }
  let resolved;
  try { resolved = removeHash(new URL(srcUrl, parentSnap.frameUrl).toString()); }
  catch { return undefined; }
  let bestIdx;
  let bestDiff = Infinity;
  for (let i = 0; i < snapshots.length; i++) {
    const candidate = snapshots[i];
    if (candidate.frameId === parentSnap.frameId) continue;
    if (parentSnap.pageId && candidate.pageId && candidate.pageId !== parentSnap.pageId) continue;
    if (removeHash(candidate.frameUrl || '') !== resolved) continue;
    const diff = Math.abs((candidate.timestamp ?? 0) - (parentSnap.timestamp ?? 0));
    // Prefer snapshots taken at or before the parent snapshot timestamp when tied.
    if (diff < bestDiff || (diff === bestDiff && (candidate.timestamp ?? 0) <= (parentSnap.timestamp ?? 0))) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function sanitizeFallbackFrameHtml(html, baseUrl, serverOrigin, hasFrameResource) {
  let out = String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<script\b[^>]*\/?>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/<(iframe|frame)\b([^>]*)>/gi, (full, tag, rawAttrs) => {
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(rawAttrs);
    if (!srcMatch) return full;
    const rawSrc = srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? '';
    let resolved;
    try { resolved = removeHash(new URL(rawSrc, baseUrl).toString()); }
    catch { return full; }
    if (!hasFrameResource(resolved)) {
      return `<${tag}${rawAttrs.replace(/\bsrc\s*=/i, '__playwright_src__=')}>`;
    }
    const rewritten = `${serverOrigin}/snapshot-frame?url=${encodeURIComponent(resolved)}`;
    return `<${tag}${rawAttrs.replace(srcMatch[0], `src="${escapeAttr(rewritten)}"`)}>`;
  });
  if (baseUrl && /^https?:\/\//.test(baseUrl) && !/<base\b/i.test(out)) {
    const baseTag = `<base href="${escapeAttr(baseUrl)}">`;
    out = /<head\b[^>]*>/i.test(out)
      ? out.replace(/<head\b[^>]*>/i, m => m + baseTag)
      : baseTag + out;
  }
  return out;
}

export function renderSnapshotHtml(snapshots, snapshotIndex, { callId, phase, serverOrigin = '', hasFrameResource } = {}) {
  const snapshot = snapshots[snapshotIndex];
  if (!snapshot) return undefined;
  const parts = [];
  if (snapshot.doctype) parts.push(`<!DOCTYPE ${snapshot.doctype}>`);

  const frameUrl = snapshot.frameUrl || '';
  const hasBase = { value: false };
  const bodyParts = [];

  // Delta offsets count snapshots of this frame only, even when the file
  // interleaves events from other frames or pages.
  let history;
  const emit = (node, idx, parentTag, parentAttrs) => {
    if (typeof node === 'string') {
      bodyParts.push(escapeHtml(node));
      return;
    }
    if (!Array.isArray(node)) return;
    // Delta-encoded subtree reference: [[deltaIndex, nodeIndex]]
    if (Array.isArray(node[0])) {
      const [distance, refNodeIdx] = node[0];
      if (!Number.isSafeInteger(distance) || distance < 1 || !Number.isSafeInteger(refNodeIdx) || refNodeIdx < 0) return;
      if (!history) {
        const indices = [], positions = new Map();
        for (let i = 0; i <= snapshotIndex; i++) {
          const s = snapshots[i];
          if (s.frameId !== snapshot.frameId || s.pageId !== snapshot.pageId) continue;
          positions.set(i, indices.length);
          indices.push(i);
        }
        history = {indices, positions};
      }
      const refSnapIdx = history.indices[history.positions.get(idx) - distance];
      if (refSnapIdx !== undefined) {
        const refSnap = snapshots[refSnapIdx];
        const target = resolveSnapshotNode(refSnap, refNodeIdx);
        if (target !== undefined) emit(target, refSnapIdx, parentTag, parentAttrs);
      }
      return;
    }
    if (typeof node[0] !== 'string') return;
    const [rawName, rawAttrs, ...children] = node;
    const upper = rawName.toUpperCase();
    if (upper === 'SCRIPT') return;
    const tag = safeTagName(upper === 'NOSCRIPT' ? 'X-NOSCRIPT' : rawName);
    if (!tag) return;
    if (upper === 'BASE') hasBase.value = true;

    const attrs = Object.entries(rawAttrs || {});
    const isFrame = upper === 'IFRAME' || upper === 'FRAME';
    const isImg = upper === 'IMG';
    const isMeta = upper === 'META';
    const hasCurrentSrc = isImg && attrs.some(([k]) => k === '__playwright_current_src__');
    const sourceWithCurrent = upper === 'SOURCE' && parentTag === 'PICTURE' && parentAttrs?.some(([k]) => k === '__playwright_current_src__');
    const unsafeMeta = isMeta && attrs.some(([k, v]) => k.toLowerCase() === 'http-equiv' && !ALLOWED_META_HTTP_EQUIV.has(String(v).trim().toLowerCase()));

    let childFrameSrc;
    let resolvedFrameTarget;
    bodyParts.push('<', tag);
    for (const [rawKey, rawVal] of attrs) {
      const value = rawVal === null || rawVal === undefined ? '' : String(rawVal);
      const lower = rawKey.toLowerCase();
      if (lower.startsWith('on')) continue;
      let key = rawKey;
      let outVal = value;
      if (isFrame && (lower === 'src' || lower === '__playwright_src__')) {
        resolvedFrameTarget = value;
        if (callId && phase) {
          const childIdx = findChildFrameSnapshot(snapshots, snapshot, value);
          if (childIdx !== undefined) {
            const childFrameId = snapshots[childIdx].frameId;
            childFrameSrc = `${serverOrigin}/snapshot/${encodeURIComponent(callId)}?phase=${encodeURIComponent(phase)}&frameId=${encodeURIComponent(childFrameId)}&snapIdx=${childIdx}`;
          } else if (hasFrameResource && frameUrl) {
            try {
              const resolved = removeHash(new URL(value, frameUrl).toString());
              if (hasFrameResource(resolved))
                childFrameSrc = `${serverOrigin}/snapshot-frame?url=${encodeURIComponent(resolved)}`;
            } catch {}
          }
        }
        key = childFrameSrc ? 'src' : '__playwright_src__';
        outVal = childFrameSrc || value;
      } else if (isFrame && (lower === 'srcdoc' || lower === 'sandbox')) {
        key = '__playwright_' + lower + '__';
      } else if (upper === 'OBJECT' && lower === 'data') {
        key = '__playwright_data__';
      } else if (upper === 'EMBED' && lower === 'src') {
        key = '__playwright_src__';
      } else if (isImg && rawKey === '__playwright_current_src__') {
        key = 'src';
      } else if ((lower === 'src' || lower === 'srcset') && (hasCurrentSrc || sourceWithCurrent)) {
        key = '_' + key;
      } else if (upper === 'TEMPLATE' && (lower === 'shadowrootmode' || lower === 'shadowroot')) {
        key = '_' + key;
      } else if (unsafeMeta && (lower === 'http-equiv' || lower === 'content')) {
        key = '_' + key;
      } else if (upper === 'LINK' && lower === 'rel' && !ALLOWED_LINK_RELS.has(value.trim().toLowerCase())) {
        key = '_' + key;
      }
      const safeKey = safeAttrName(key);
      if (!safeKey) continue;
      bodyParts.push(` ${safeKey}="${escapeAttr(outVal)}"`);
    }
    if (isFrame && !childFrameSrc && resolvedFrameTarget) {
      // Keep original src neutralized if no matching frame snapshot was found.
    }
    bodyParts.push('>');
    if (upper === 'HEAD' && frameUrl && !hasBase.value && /^https?:\/\//.test(frameUrl)) {
      bodyParts.push(`<base href="${escapeAttr(frameUrl)}">`);
      hasBase.value = true;
    }
    if (VOID_TAGS.has(upper)) return;
    for (const child of children) emit(child, idx, upper, attrs);
    bodyParts.push('</', tag, '>');
  };

  if (snapshot.html !== undefined) emit(snapshot.html, snapshotIndex, undefined, undefined);
  let html = parts.join('') + bodyParts.join('');
  if (frameUrl && !hasBase.value && /^https?:\/\//.test(frameUrl)) {
    html = `<base href="${escapeAttr(frameUrl)}">` + html;
  }
  return html;
}

function resolveSnapshotNode(snapshot, nodeIndex) {
  if (!snapshot) return undefined;
  const html = snapshot.html;
  if (html === undefined) return undefined;
  // Post-order indexing matching Playwright's snapshotNodes(): children first,
  // then element; skip delta-encoded subtree references.
  if (Array.isArray(snapshot._flatNodes)) return snapshot._flatNodes[nodeIndex];
  const flat = [];
  const walk = n => {
    if (typeof n === 'string') {
      flat.push(n);
    } else if (Array.isArray(n) && typeof n[0] === 'string') {
      for (let i = 2; i < n.length; i++) walk(n[i]);
      flat.push(n);
    }
  };
  walk(html);
  snapshot._flatNodes = flat;
  return flat[nodeIndex];
}

function snapshotServiceWorkerSource() {
  return `
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin === self.location.origin) return;
  event.respondWith((async () => {
    const client = event.clientId ? await self.clients.get(event.clientId) : null;
    if (!client) return new Response('No client', { status: 500 });
    const params = new URLSearchParams({
      frame: client.url,
      url: event.request.url,
      method: event.request.method,
    });
    return fetch(new URL('__pwsnapshot/resource?' + params.toString(), self.registration.scope));
  })());
});
`;
}

function bootstrapSnapshotHtml(swUrl, snapshotUrl, scope) {
  return `<!DOCTYPE html><html><body><script>
(async () => {
  await navigator.serviceWorker.register(${JSON.stringify(swUrl)}, { scope: ${JSON.stringify(scope)} });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller)
    await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  location.replace(${JSON.stringify(snapshotUrl)});
})();
</script></body></html>`;
}

export async function startSnapshotServer(trace, callId, phase) {
  const { snapshots, resources, resourceOverrides } = trace.model;
  const nonce = randomBytes(16).toString('base64');
  const startStamp = Date.now();
  const findResource = (url, method) => {
    const cleanUrl = removeHash(url);
    const override = resourceOverrides.get(cleanUrl);
    if (override) return { override };
    const wantMethod = (method || 'GET').toUpperCase();
    for (let i = resources.length - 1; i >= 0; i--) {
      const r = resources[i];
      if (removeHash(r.request?.url || '') === cleanUrl && (r.request?.method || 'GET').toUpperCase() === wantMethod)
        return { resource: r };
    }
    return undefined;
  };

  const hasFrameResource = url => {
    const match = findResource(url, 'GET');
    if (!match || !match.resource) return false;
    const mime = (match.resource.response?.content?.mimeType || '').toLowerCase();
    return mime.includes('text/html') || mime.includes('application/xhtml');
  };

  const prefix = '/' + randomBytes(32).toString('hex');
  let serverOrigin = '';
  const server = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + req.socket.localPort;
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
        (req.headers.origin !== undefined && req.headers.origin !== origin) ||
        !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(403).end();
      return;
    }
    const parsed = URL.parse(req.url, origin);
    if (!parsed || parsed.origin !== origin || !parsed.pathname.startsWith(prefix + '/')) {
      if (req.url === prefix) res.writeHead(302, {Location:prefix + '/'}).end();
      else res.writeHead(404).end();
      return;
    }
    parsed.pathname = parsed.pathname.slice(prefix.length);
    if (parsed.pathname === '/snapshot-frame') {
      const targetUrl = parsed.searchParams.get('url') || '';
      const match = findResource(targetUrl, 'GET');
      if (!match || !match.resource) {
        res.writeHead(404);
        res.end();
        return;
      }
      const r = match.resource;
      const rel = resolveResourceRelPath(r.response?.content);
      let body = rel ? await trace.readResource(rel) : undefined;
      if (!body && r.response?.content?.text !== undefined)
        body = Buffer.from(r.response.content.text, r.response.content.encoding === 'base64' ? 'base64' : 'utf8');
      const rawHtml = body ? body.toString('utf8') : '';
      const html = sanitizeFallbackFrameHtml(rawHtml, targetUrl, serverOrigin, hasFrameResource);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `script-src 'nonce-${nonce}'; object-src 'none'; form-action 'none'`,
      });
      res.end(html);
      return;
    }
    if (parsed.pathname === '/__pwsnapshot/sw.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript',
        'Service-Worker-Allowed': prefix + '/',
      });
      res.end(snapshotServiceWorkerSource());
      return;
    }
    if (parsed.pathname === '/__pwsnapshot/resource') {
      const targetUrl = parsed.searchParams.get('url') || '';
      const method = parsed.searchParams.get('method') || 'GET';
      const match = findResource(targetUrl, method);
      if (!match) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (match.override) {
        const body = await trace.readResource(join('resources', match.override.sha1));
        res.writeHead(200, { 'Content-Length': String(body?.length ?? 0) });
        res.end(body ?? Buffer.alloc(0));
        return;
      }
      const r = match.resource;
      const rel = resolveResourceRelPath(r.response?.content);
      let body = rel ? await trace.readResource(rel) : undefined;
      if (!body && r.response?.content?.text !== undefined)
        body = Buffer.from(r.response.content.text, r.response.content.encoding === 'base64' ? 'base64' : 'utf8');
      if (!body) body = Buffer.alloc(0);
      let contentType = r.response?.content?.mimeType || '';
      if (/^text\/|^application\/(javascript|json)/.test(contentType) && !contentType.includes('charset'))
        contentType += '; charset=utf-8';
      const headers = {};
      if (contentType && contentType !== 'x-unknown') headers['content-type'] = contentType;
      for (const h of r.response?.headers || []) {
        const lower = h.name.toLowerCase();
        // Recorded headers must not set cookies, enable CORS or redirect the viewer.
        if (!['content-type', 'content-language', 'content-range', 'accept-ranges'].includes(lower)) continue;
        headers[lower] = h.value;
      }
      headers['content-security-policy'] = "default-src 'none'; sandbox";
      headers['content-length'] = String(body.length);
      const status = r.response?.status ?? 200;
      const nullBody = status === 101 || status === 204 || status === 205 || status === 304;
      res.writeHead(status > 0 ? status : 200, headers);
      res.end(nullBody ? undefined : body);
      return;
    }
    if (parsed.pathname.startsWith('/snapshot/')) {
      const snapCallId = decodeURIComponent(parsed.pathname.slice('/snapshot/'.length));
      const snapPhase = parsed.searchParams.get('phase') || phase;
      const explicitIdx = parsed.searchParams.get('snapIdx');
      const frameId = parsed.searchParams.get('frameId');
      let idx = explicitIdx !== null ? parseInt(explicitIdx, 10) : undefined;
      if (idx === undefined || Number.isNaN(idx)) {
        if (frameId) {
          idx = snapshots.findIndex(s => {
            if (s.frameId !== frameId || (snapCallId && s.callId !== snapCallId)) return false;
            const recordedPhase = s.phase ?? /^(before|action|after)@/.exec(s.snapshotName ?? '')?.[1];
            return !recordedPhase || recordedPhase === snapPhase;
          });
        } else {
          idx = trace.model.snapshotIndexForCall(snapCallId, snapPhase);
        }
      }
      if (idx === undefined || idx < 0 || !snapshots[idx]) {
        res.writeHead(404);
        res.end();
        return;
      }
      const html = renderSnapshotHtml(snapshots, idx, { callId: snapCallId, phase: snapPhase, serverOrigin, hasFrameResource });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `script-src 'nonce-${nonce}'; object-src 'none'; form-action 'none'`,
      });
      res.end(html);
      return;
    }
    const snapshotUrl = `${prefix}/snapshot/${encodeURIComponent(callId)}?phase=${encodeURIComponent(phase)}`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(bootstrapSnapshotHtml(`${prefix}/__pwsnapshot/sw.js?v=${startStamp}`, snapshotUrl, prefix + '/'));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}${prefix}`;
  serverOrigin = url;
  return {
    url,
    stop: () => new Promise(done => server.close(() => done())),
  };
}

// ---- output file saving ----

async function saveOutputFile(cwd, fileName, content, explicitOutput) {
  let outFile;
  if (explicitOutput) {
    outFile = explicitOutput;
    await mkdir(dirname(resolve(cwd, outFile)), { recursive: true });
    await writeFile(resolve(cwd, outFile), content);
  } else {
    const outRoot = join(cwd, CLI_OUTPUT_DIR);
    const resolved = resolveWithinRoot(outRoot, fileName);
    if (!resolved) throw new Error(`Attachment name '${fileName}' escapes output directory`);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, content);
    outFile = relative(cwd, resolved);
  }
  return outFile;
}

// ---- subcommand handlers ----

async function cmdOpen(args, cwd) {
  const traceFile = args[0];
  if (!traceFile) throw new Error('Usage: playwright-cli trace open <trace>');
  await openTrace(traceFile, cwd);
  const trace = await loadTrace(cwd);
  const m = trace.model;
  const info = {
    browser: m.browserName || 'unknown',
    platform: m.platform || 'unknown',
    playwrightVersion: m.playwrightVersion || 'unknown',
    title: m.title || '',
    duration: msToString(Math.max(0, m.endTime - m.startTime)),
    startTime: m.wallTime ? new Date(m.wallTime).toISOString() : 'unknown',
    viewport: m.options.viewport ? `${m.options.viewport.width}x${m.options.viewport.height}` : 'default',
    actions: m.actions.length,
    pages: m.pages.length,
    network: m.resources.length,
    errors: m.errorDescriptors.length,
    attachments: m.attachments.length,
    consoleMessages: m.events.filter(e => e.type === 'console').length,
  };
  console.log('');
  console.log(`  Browser:      ${info.browser}`);
  console.log(`  Platform:     ${info.platform}`);
  console.log(`  Playwright:   ${info.playwrightVersion}`);
  if (info.title) console.log(`  Title:        ${info.title}`);
  console.log(`  Duration:     ${info.duration}`);
  console.log(`  Start time:   ${info.startTime}`);
  console.log(`  Viewport:     ${info.viewport}`);
  console.log(`  Actions:      ${info.actions}`);
  console.log(`  Pages:        ${info.pages}`);
  console.log(`  Network:      ${info.network} requests`);
  console.log(`  Errors:       ${info.errors}`);
  console.log(`  Attachments:  ${info.attachments}`);
  console.log(`  Console:      ${info.consoleMessages} messages`);
  if (m.unreadableLines) console.log(`  Warning:      the trace is incomplete, ${m.unreadableLines} unreadable ${m.unreadableLines === 1 ? 'line was' : 'lines were'} skipped`);
  console.log('');
}

async function cmdClose(cwd) {
  await closeTrace(cwd);
}

async function cmdActions(opts, cwd) {
  const trace = await loadTrace(cwd);
  const options = { grep: opts.grep, errorsOnly: !!opts['errors-only'] };
  if (opts.json) {
    console.log(JSON.stringify(collectTraceActions(trace, options), null, 2));
    return;
  }
  const actions = filterActions(trace.model.actions, options);
  const { rootItem } = buildActionTree(actions);
  console.log(`  ${'#'.padStart(4)} ${'Time'.padEnd(9)}  ${'Action'.padEnd(55)} ${'Duration'.padStart(8)}`);
  console.log(`  ${'─'.repeat(4)} ${'─'.repeat(9)}  ${'─'.repeat(55)} ${'─'.repeat(8)}`);
  const visit = (item, indent) => {
    const action = item.action;
    const ordinal = trace.callIdToOrdinal.get(action.callId) ?? '?';
    const ts = formatTimestamp(action.startTime, trace.model.startTime);
    const duration = action.endTime ? msToString(action.endTime - action.startTime) : 'running';
    const title = actionTitle(action);
    const subtitle = actionSubtitle(action);
    const error = action.error ? '  ✗' : '';
    const prefix = `  ${(ordinal + '.').padStart(4)} ${ts}  ${indent}`;
    console.log(`${prefix}${title.padEnd(Math.max(1, 55 - indent.length))} ${duration.padStart(8)}${error}`);
    if (subtitle) console.log(`${' '.repeat(prefix.length)}${subtitle}`);
    for (const child of item.children) visit(child, indent + '  ');
  };
  for (const child of rootItem.children) visit(child, '');
}

async function cmdAction(actionId, cwd) {
  const trace = await loadTrace(cwd);
  const action = trace.resolveActionId(actionId);
  if (!action) {
    console.error(`Action '${actionId}' not found. Use 'trace actions' to see available action IDs.`);
    process.exitCode = 1;
    return;
  }
  console.log(`\n  ${actionFullTitle(action)}\n`);
  console.log('  Time');
  console.log(`    start:     ${formatTimestamp(action.startTime, trace.model.startTime)}`);
  const duration = action.endTime ? msToString(action.endTime - action.startTime) : (action.error ? 'Timed Out' : 'Running');
  console.log(`    duration:  ${duration}`);
  const paramKeys = Object.keys(action.params || {}).filter(name => name !== 'info');
  if (paramKeys.length) {
    console.log('\n  Parameters');
    for (const key of paramKeys) console.log(`    ${key}: ${formatParamValue(action.params[key])}`);
  }
  if (action.result) {
    console.log('\n  Return value');
    for (const [key, value] of Object.entries(action.result)) console.log(`    ${key}: ${formatParamValue(value)}`);
  }
  if (action.error) {
    console.log('\n  Error');
    console.log(`    ${action.error.message || action.error.name || 'Error'}`);
  }
  if (action.log.length) {
    console.log('\n  Log');
    for (const entry of action.log) {
      const time = entry.time !== -1 ? formatTimestamp(entry.time, trace.model.startTime) : '';
      console.log(`    ${time.padEnd(12)} ${entry.message}`);
    }
  }
  if (action.stack?.length) {
    console.log('\n  Source');
    for (const frame of action.stack.slice(0, 5)) {
      const file = String(frame.file || '').replace(/.*[/\\](.*)/, '$1');
      console.log(`    ${file}:${frame.line}:${frame.column}`);
    }
  }
  const phases = ACTION_PHASES.filter(phase => trace.model.hasSnapshotForCall(action.callId, phase));
  if (phases.length) {
    console.log('\n  Snapshots');
    console.log(`    available: ${phases.join(', ')}`);
    console.log(`    usage:     npx playwright trace snapshot ${actionId} --phase <${phases.join('|')}>`);
  }
  console.log('');
}

async function cmdRequests(opts, cwd) {
  const trace = await loadTrace(cwd);
  const model = trace.model;
  let indexed = model.resources.map((resource, i) => ({ resource, ordinal: i + 1 }));
  if (opts.grep) {
    const pattern = new RegExp(opts.grep, 'i');
    indexed = indexed.filter(({ resource: r }) => pattern.test(r.request?.url || ''));
  }
  if (opts.method) {
    const want = String(opts.method).toLowerCase();
    indexed = indexed.filter(({ resource: r }) => (r.request?.method || '').toLowerCase() === want);
  }
  if (opts.status !== undefined) {
    const code = parseInt(opts.status, 10);
    indexed = indexed.filter(({ resource: r }) => r.response?.status === code);
  }
  if (opts.failed) indexed = indexed.filter(({ resource: r }) => isFailedRequest(r));

  if (opts.json) {
    console.log(JSON.stringify(indexed.map(({ resource: r, ordinal }) => ({
      ordinal,
      method: r.request?.method || 'GET',
      url: r.request?.url || '',
      status: r.response?.status ?? 0,
      duration: r.time ?? 0,
      failure: r.response?._failureText ?? r._failureText ?? null,
    })), null, 2));
    return;
  }
  if (!indexed.length) {
    console.log('  No network requests');
    return;
  }
  console.log(`  ${'#'.padStart(4)} ${'Start'.padEnd(9)} ${'Method'.padEnd(8)} ${'Status'.padEnd(8)} ${'Name'.padEnd(45)} ${'Duration'.padStart(10)} ${'Size'.padStart(8)} ${'Route'.padEnd(10)}`);
  console.log(`  ${'─'.repeat(4)} ${'─'.repeat(9)} ${'─'.repeat(8)} ${'─'.repeat(8)} ${'─'.repeat(45)} ${'─'.repeat(10)} ${'─'.repeat(8)} ${'─'.repeat(10)}`);
  for (const { resource: r, ordinal } of indexed) {
    const urlStr = r.request?.url || '';
    let name;
    try {
      const parsed = new URL(urlStr);
      name = parsed.pathname.slice(parsed.pathname.lastIndexOf('/') + 1) || parsed.host;
      if (parsed.search) name += parsed.search;
    } catch {
      name = urlStr;
    }
    if (name.length > 45) name = name.slice(0, 42) + '...';
    const status = r.response?.status > 0 ? String(r.response.status) : 'ERR';
    const size = r.response?._transferSize > 0 ? r.response._transferSize : (r.response?.bodySize ?? -1);
    const route = formatRouteStatus(r);
    const start = r._monotonicTime ? formatTimestamp(r._monotonicTime, model.startTime) : '-';
    const duration = typeof r.time === 'number' && r.time >= 0 ? msToString(r.time) : (route === 'aborted' ? '0ms' : '-');
    console.log(`  ${(ordinal + '.').padStart(4)} ${start.padEnd(9)} ${(r.request?.method || 'GET').padEnd(8)} ${status.padEnd(8)} ${name.padEnd(45)} ${duration.padStart(10)} ${bytesToString(size).padStart(8)} ${route.padEnd(10)}`);
  }
}

async function cmdRequest(requestId, cwd) {
  const trace = await loadTrace(cwd);
  const model = trace.model;
  const ordinal = parseInt(requestId, 10);
  const r = !Number.isNaN(ordinal) && ordinal >= 1 && ordinal <= model.resources.length
    ? model.resources[ordinal - 1]
    : undefined;
  if (!r) {
    console.error(`Request '${requestId}' not found. Use 'trace requests' to see available request IDs.`);
    process.exitCode = 1;
    return;
  }
  const status = r.response?.status > 0 ? `${r.response.status} ${r.response.statusText || ''}`.trim() : 'ERR';
  const size = r.response?._transferSize > 0 ? r.response._transferSize : (r.response?.bodySize ?? -1);

  console.log(`\n  ${r.request?.method || 'GET'} ${r.request?.url || ''}\n`);
  console.log('  General');
  console.log(`    status:    ${status}`);
  if (r._monotonicTime) console.log(`    start:     ${formatTimestamp(r._monotonicTime, model.startTime)}`);
  console.log(`    duration:  ${msToString(r.time ?? 0)}`);
  console.log(`    size:      ${bytesToString(size)}`);
  if (r.response?.content?.mimeType) console.log(`    type:      ${r.response.content.mimeType}`);
  const route = formatRouteStatus(r);
  if (route) console.log(`    route:     ${route}`);
  if (r.serverIPAddress) console.log(`    server:    ${r.serverIPAddress}${r._serverPort ? ':' + r._serverPort : ''}`);
  const failure = r.response?._failureText ?? r._failureText;
  if (failure) console.log(`    error:     ${failure}`);

  if (r.request?.headers?.length) {
    console.log('\n  Request headers');
    for (const h of r.request.headers) console.log(`    ${h.name}: ${h.value}`);
  }
  if (r.request?.postData) {
    console.log('\n  Request body');
    const rel = resolveResourceRelPath(r.request.postData);
    if (rel) {
      console.log(`    ${relative(cwd, join(model.traceUri, rel))}`);
    } else if (r.request.postData.text !== undefined) {
      const text = r.request.postData.text.length > 2000
        ? r.request.postData.text.slice(0, 2000) + '...'
        : r.request.postData.text;
      console.log(`    ${text}`);
    }
  }
  if (r.response?.headers?.length) {
    console.log('\n  Response headers');
    for (const h of r.response.headers) console.log(`    ${h.name}: ${h.value}`);
  }
  const bodySize = r.response?.bodySize ?? 0;
  const respRel = resolveResourceRelPath(r.response?.content);
  if (bodySize > 0 || respRel) {
    if (respRel) {
      console.log('\n  Response body');
      console.log(`    ${relative(cwd, join(model.traceUri, respRel))}`);
    } else if (r.response?.content?.text) {
      const text = r.response.content.text.length > 2000
        ? r.response.content.text.slice(0, 2000) + '...'
        : r.response.content.text;
      console.log('\n  Response body');
      console.log(`    ${text}`);
    }
  }
  if (r._securityDetails) {
    console.log('\n  Security');
    if (r._securityDetails.protocol) console.log(`    protocol:  ${r._securityDetails.protocol}`);
    if (r._securityDetails.subjectName) console.log(`    subject:   ${r._securityDetails.subjectName}`);
    if (r._securityDetails.issuer) console.log(`    issuer:    ${r._securityDetails.issuer}`);
  }
  console.log('');
}

async function cmdConsole(opts, cwd) {
  const trace = await loadTrace(cwd);
  const model = trace.model;
  const items = [];
  for (const event of model.events) {
    if (event.type === 'console') {
      const url = event.location?.url || '';
      const filename = url ? url.slice(url.lastIndexOf('/') + 1) : '<anonymous>';
      items.push({
        type: 'browser',
        level: event.messageType || 'log',
        text: event.text ?? '',
        location: `${filename}:${event.location?.lineNumber ?? 0}`,
        timestamp: event.time ?? 0,
      });
    } else if (event.type === 'event' && event.method === 'pageError') {
      const err = event.params?.error;
      items.push({
        type: 'browser',
        level: 'error',
        text: err?.error?.message || String(err?.value || ''),
        timestamp: event.time ?? 0,
      });
    }
  }
  for (const event of model.stdio) {
    const text = stdioText(event);
    if (!text) continue;
    items.push({
      type: event.type,
      level: event.type === 'stderr' ? 'error' : 'info',
      text,
      timestamp: event.timestamp ?? 0,
    });
  }
  items.sort((a, b) => a.timestamp - b.timestamp);

  let filtered = items.map((item, i) => ({ ...item, ordinal: i + 1 }));
  if (opts.stdio) filtered = filtered.filter(item => item.type !== 'browser');
  if (opts.browser) filtered = filtered.filter(item => item.type === 'browser');
  if (opts['errors-only']) filtered = filtered.filter(item => item.level === 'error');
  if (opts.warnings) filtered = filtered.filter(item => item.level === 'error' || item.level === 'warning');
  if (opts.grep) {
    const pattern = new RegExp(opts.grep, 'i');
    filtered = filtered.filter(item => pattern.test(item.text));
  }

  if (opts.json) {
    console.log(JSON.stringify(filtered.map(item => ({
      ordinal: item.ordinal,
      type: item.type === 'browser' ? item.level : item.type,
      text: item.text,
      location: item.location ?? null,
    })), null, 2));
    return;
  }
  if (!filtered.length) {
    console.log('  No console entries');
    return;
  }
  for (const item of filtered) {
    const ts = formatTimestamp(item.timestamp, model.startTime);
    const source = item.type === 'browser' ? '[browser]' : `[${item.type}]`;
    const location = item.location ? `  ${item.location}` : '';
    console.log(`  ${ts}  ${source.padEnd(10)} ${item.level.padEnd(8)} ${item.text}${location}`);
  }
}

async function cmdErrors(opts, cwd) {
  const trace = await loadTrace(cwd);
  if (opts.json) {
    console.log(JSON.stringify(collectTraceErrors(trace), null, 2));
    return;
  }
  const descriptors = trace.model.errorDescriptors;
  if (!descriptors.length) {
    console.log('  No errors');
    return;
  }
  for (const error of descriptors) {
    console.log(error.action ? `\n  ✗ ${actionFullTitle(error.action)}` : '\n  ✗ Error');
    if (error.stack?.length) {
      const frame = error.stack[0];
      const file = String(frame.file || '').replace(/.*[/\\](.*)/, '$1');
      console.log(`    at ${file}:${frame.line}:${frame.column}`);
    }
    console.log('');
    console.log(error.message.split('\n').map(l => `    ${l}`).join('\n'));
  }
  console.log('');
}

async function cmdSummary(opts, cwd) {
  const trace = await loadTrace(cwd);
  const model = trace.model;
  const actions = collectTraceActions(trace);
  const failedActions = actions.filter(a => a.status === 'failed');
  const firstFailed = failedActions[0];
  const errors = collectTraceErrors(trace);
  const summary = {
    metadata: {
      browser: model.browserName || null,
      viewport: model.options.viewport ?? null,
      platform: model.platform || null,
      testTitle: model.title || null,
      duration: Math.max(0, model.endTime - model.startTime),
    },
    actions: {
      total: actions.length,
      passed: actions.length - failedActions.length,
      failed: failedActions.length,
      firstFailed: firstFailed ? { ordinal: firstFailed.ordinal, title: firstFailed.title } : null,
    },
    network: {
      total: model.resources.length,
      ok: model.resources.filter(r => !isFailedRequest(r) && (r.response?.status ?? 0) >= 200 && (r.response?.status ?? 0) < 400).length,
      errors: model.resources.filter(isFailedRequest).length,
    },
    console: {
      errors: errors.filter(e => e.type === 'console').length,
    },
    errors: {
      total: errors.length,
      pageErrors: errors.filter(e => e.type === 'pageError').length,
    },
  };
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  const viewport = summary.metadata.viewport;
  console.log('');
  console.log(`  Browser:      ${summary.metadata.browser || 'unknown'}`);
  console.log(`  Platform:     ${summary.metadata.platform || 'unknown'}`);
  console.log(`  Viewport:     ${viewport ? `${viewport.width}x${viewport.height}` : 'default'}`);
  if (summary.metadata.testTitle) console.log(`  Title:        ${summary.metadata.testTitle}`);
  console.log(`  Duration:     ${msToString(summary.metadata.duration)}`);
  console.log(`  Actions:      ${summary.actions.total} total (${summary.actions.passed} passed, ${summary.actions.failed} failed)`);
  if (firstFailed) console.log(`  First failed: #${firstFailed.ordinal} ${firstFailed.title}`);
  console.log(`  Network:      ${summary.network.total} requests (${summary.network.ok} successful, ${summary.network.errors} errors)`);
  console.log(`  Console:      ${summary.console.errors} errors`);
  console.log(`  Errors:       ${summary.errors.total} total (${summary.errors.pageErrors} page errors)`);
  console.log('');
}

async function cmdAttachments(cwd) {
  const trace = await loadTrace(cwd);
  const attachments = trace.model.attachments;
  if (!attachments.length) {
    console.log('  No attachments');
    return;
  }
  console.log(`  ${'#'.padStart(4)} ${'Name'.padEnd(40)} ${'Content-Type'.padEnd(30)} ${'Action'.padEnd(8)}`);
  console.log(`  ${'─'.repeat(4)} ${'─'.repeat(40)} ${'─'.repeat(30)} ${'─'.repeat(8)}`);
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    const actionOrdinal = trace.callIdToOrdinal.get(a.callId);
    console.log(`  ${((i + 1) + '.').padStart(4)} ${(a.name || '').padEnd(40)} ${(a.contentType || '').padEnd(30)} ${(actionOrdinal !== undefined ? String(actionOrdinal) : a.callId).padEnd(8)}`);
  }
}

async function cmdAttachment(attachmentId, opts, cwd) {
  const trace = await loadTrace(cwd);
  const attachments = trace.model.attachments;
  const ordinal = parseInt(attachmentId, 10);
  const attachment = !Number.isNaN(ordinal) && ordinal >= 1 && ordinal <= attachments.length
    ? attachments[ordinal - 1]
    : undefined;
  if (!attachment) {
    console.error(`Attachment '${attachmentId}' not found. Use 'trace attachments' to see available attachments.`);
    process.exitCode = 1;
    return;
  }
  let content;
  const rel = resolveResourceRelPath(attachment);
  if (rel) content = await trace.readResource(rel);
  if (content === undefined && attachment.base64 !== undefined)
    content = Buffer.from(attachment.base64, 'base64');
  if (content === undefined) {
    console.error('Could not extract attachment content.');
    process.exitCode = 1;
    return;
  }
  const outFile = await saveOutputFile(cwd, attachment.name, content, opts.output);
  console.log(`  Attachment saved to ${outFile}`);
}

async function cmdScreenshot(actionId, opts, cwd) {
  const trace = await loadTrace(cwd);
  const action = trace.resolveActionId(actionId);
  if (!action) {
    console.error(`Action '${actionId}' not found.`);
    process.exitCode = 1;
    return;
  }
  const file = closestScreenshotForAction(trace, action);
  if (!file) {
    console.error(`No screenshot found for action '${actionId}'.`);
    process.exitCode = 1;
    return;
  }
  const buffer = await trace.readResource(file);
  if (!buffer) {
    console.error('Screenshot resource not found.');
    process.exitCode = 1;
    return;
  }
  const outFile = await saveOutputFile(cwd, `screenshot-${actionId}.png`, buffer, opts.output);
  console.log(`  Screenshot saved to ${outFile}`);
}

async function cmdSnapshot(actionId, opts, browserArgs, cwd) {
  const trace = await loadTrace(cwd);
  const action = trace.resolveActionId(actionId);
  if (!action) {
    console.error(`Action '${actionId}' not found.`);
    process.exitCode = 1;
    return;
  }
  let phase;
  if (opts.phase) {
    phase = ACTION_PHASES.find(p => p === opts.phase);
    if (!phase) {
      console.error(`Unknown snapshot phase '${opts.phase}', expected one of: ${ACTION_PHASES.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
  } else {
    phase = ACTION_PHASES.find(p => trace.model.hasSnapshotForCall(action.callId, p));
  }
  if (!phase || !trace.model.hasSnapshotForCall(action.callId, phase)) {
    console.error(`No snapshot found for action '${actionId}'.`);
    process.exitCode = 1;
    return;
  }

  const server = await startSnapshotServer(trace, action.callId, phase);
  if (opts.serve) {
    console.log(`Serving snapshot at ${server.url}`);
    await new Promise(resolveStop => {
      process.once('SIGINT', resolveStop);
      process.once('SIGTERM', resolveStop);
    });
    await server.stop();
    return;
  }

  const driverPath = process.env.BLOOD_DRIVER || join(root, 'form-test');
  let browser;
  try {
    browser = await engines.chromium.launch({ headless: true, driverPath });
    const config = resolveConfig({ cwd, workspace: cwd, options: { browser: 'chromium' } });
    const session = new Session(browser, config);
    const tab = await session.ensureTab();
    await tab.page.goto(server.url);
    await tab.page.waitForURL(url => String(url).startsWith(server.url + '/snapshot/'));
    await tab.page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});

    const cmdArgv = browserArgs.length ? browserArgs : ['snapshot'];
    const parsed = parseArgv(cmdArgv);
    const cmdName = parsed.positional[0];
    const command = commands.get(cmdName);
    if (!command || typeof tools[cmdName] !== 'function') {
      throw new Error(`Unknown command: ${cmdName}`);
    }
    const { json: _json, raw, session: _session, ...rest } = parsed.options;
    const params = bindArguments(command, parsed.positional.slice(1), rest);
    const response = new Response(session, { cwd, raw: raw || command.raw, json: !!opts.json });
    const targetTab = withoutPage.has(cmdName) ? session.tab : await session.ensureTab();
    await tools[cmdName](session, targetTab, params, response);
    const rendered = await response.render();
    if (rendered.text) console.log(rendered.text);
    if (rendered.isError) process.exitCode = 1;
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await server.stop().catch(() => {});
  }
}

// ---- argument parsing & dispatch ----

const TRACE_BOOLEANS = new Set(['json', 'errors-only', 'warnings', 'browser', 'stdio', 'failed', 'serve', 'help']);
const TRACE_SHORTS = { o: 'output', h: 'help' };

function parseTraceArgs(argv) {
  const dashDash = argv.indexOf('--');
  const mainArgv = dashDash >= 0 ? argv.slice(0, dashDash) : argv;
  const passThrough = dashDash >= 0 ? argv.slice(dashDash + 1) : [];
  const positional = [];
  const options = Object.create(null);
  for (let i = 0; i < mainArgv.length; i++) {
    const arg = mainArgv[i];
    const match = /^(?:--([^=]+)|-([A-Za-z]))(?:=([\s\S]*))?$/.exec(arg);
    if (!match) {
      positional.push(arg);
      continue;
    }
    let [, key, letter, value] = match;
    if (letter) key = TRACE_SHORTS[letter] ?? letter;
    if (value !== undefined) {
      options[key] = value;
    } else if (TRACE_BOOLEANS.has(key) || i + 1 === mainArgv.length || /^--?[A-Za-z]/.test(mainArgv[i + 1])) {
      options[key] = true;
    } else {
      options[key] = mainArgv[++i];
    }
  }
  return { positional, options, passThrough };
}

export function traceHelp() {
  return [
    'Usage: playwright-cli trace <command> [args] [options]',
    '',
    'Commands:',
    '  open <trace>                 Extract trace file for inspection',
    '  close                        Remove extracted trace data',
    '  actions                      List actions in the trace',
    '  action <action-id>           Show details of a specific action',
    '  requests                     Show network requests',
    '  request <request-id>         Show details of a specific network request',
    '  console                      Show console messages',
    '  errors                       Show errors with stack traces',
    '  summary                      Show trace metadata and diagnostic counts',
    '  snapshot <action-id>         Run a playwright-cli command against a DOM snapshot',
    '  screenshot <action-id>       Save screencast screenshot for an action',
    '  attachments                  List trace attachments',
    '  attachment <attachment-id>   Extract a trace attachment by its number',
  ].join('\n');
}

export async function runTraceCommand(argv, { cwd = process.cwd() } = {}) {
  const { positional, options, passThrough } = parseTraceArgs(argv);
  const [sub, ...rest] = positional;
  if (!sub || (options.help && !sub)) {
    console.log(traceHelp());
    return;
  }
  if (options.help) {
    console.log(traceHelp());
    return;
  }
  switch (sub) {
    case 'open':
      return cmdOpen(rest, cwd);
    case 'close':
      return cmdClose(cwd);
    case 'actions':
      return cmdActions(options, cwd);
    case 'action':
      if (!rest[0]) throw new Error('Usage: playwright-cli trace action <action-id>');
      return cmdAction(rest[0], cwd);
    case 'requests':
      return cmdRequests(options, cwd);
    case 'request':
      if (!rest[0]) throw new Error('Usage: playwright-cli trace request <request-id>');
      return cmdRequest(rest[0], cwd);
    case 'console':
      return cmdConsole(options, cwd);
    case 'errors':
      return cmdErrors(options, cwd);
    case 'summary':
      return cmdSummary(options, cwd);
    case 'attachments':
      return cmdAttachments(cwd);
    case 'attachment':
      if (!rest[0]) throw new Error('Usage: playwright-cli trace attachment <attachment-id> [-o <path>]');
      return cmdAttachment(rest[0], options, cwd);
    case 'screenshot':
      if (!rest[0]) throw new Error('Usage: playwright-cli trace screenshot <action-id> [-o <path>]');
      return cmdScreenshot(rest[0], options, cwd);
    case 'snapshot':
      if (!rest[0]) throw new Error('Usage: playwright-cli trace snapshot <action-id> [--phase <phase>] [--serve] [-- <cmd...>]');
      return cmdSnapshot(rest[0], options, passThrough, cwd);
    default:
      throw new Error(`Unknown trace command: ${sub}\n\n${traceHelp()}`);
  }
}
