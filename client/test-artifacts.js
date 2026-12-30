import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, parse, relative, resolve, sep } from 'node:path';
import { nextSnapshotName, sanitize, sanitizeName, snapshotExtension, testName } from './snapshot-name.js';

const mime = {
  '.txt':'text/plain', '.log':'text/plain', '.md':'text/markdown', '.csv':'text/csv',
  '.css':'text/css', '.html':'text/html', '.htm':'text/html', '.js':'text/javascript',
  '.xml':'application/xml', '.json':'application/json', '.pdf':'application/pdf',
  '.zip':'application/zip', '.gz':'application/gzip', '.png':'image/png', '.svg':'image/svg+xml',
  '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.webp':'image/webp',
  '.webm':'video/webm', '.mp4':'video/mp4', '.mp3':'audio/mpeg', '.wav':'audio/wav',
};

// Keep Unicode and literal hyphens. Fold unsafe ASCII punctuation,
// whitespace and path separators into a single dash.
export function fileLabel(text) {
  return text.replace(/[^a-zA-Z0-9\u0080-\uFFFF-]+/g, '-');
}

export function fileHash(text) {
  return createHash('sha1').update(text).digest('hex');
}

export function attemptDirectory(info, project, file) {
  const rel = relative(project.testDir, file);
  const stem = rel.replace(/\.(test|spec)\.[cm]?[jt]sx?$/, '').split(sep).join('-');
  const rootRel = project.rootDir ? relative(project.rootDir, file) : rel;
  const parts = info.titlePath[0] === rel || info.titlePath[0] === rootRel ? info.titlePath.slice(1) : info.titlePath;
  let name = stem + '-' + fileLabel(parts.join(' '));
  // Keep the readable ends of long names and distinguish their middles.
  if (name.length > 60) name = name.slice(0, 26) + '-' + fileHash(name).slice(0, 5) + '-' + name.slice(-27);
  if (project.id) name += '-' + fileLabel(project.id);
  if (info.retry) name += '-retry' + info.retry;
  if (info.repeatEachIndex) name += '-repeat' + info.repeatEachIndex;
  return join(project.outputDir, name);
}

// Protected output roots survive cleanup. Only reuse directories marked by
// this test and retry. A directory without a marker may contain user files.
export function reserveAttemptDirectory(info, project, file) {
  const base = attemptDirectory(info, project, file);
  // Attempts subject to cleanup need fresh directories. Never inspect a
  // directory that another worker may remove after a passing attempt.
  const reuse = project.claimDir && (project.preserveOutput ?? 'always') === 'always';
  const owner = info.testId + ':' + info.retry;
  mkdirSync(dirname(base), {recursive:true});
  for (let n = 0; ; ++n) {
    const suffix = n ? '-' + fileHash(info.testId).slice(0, 5) + (n > 1 ? '-' + (n - 1) : '') : '';
    const candidate = base + suffix;
    const marker = join(candidate, '.bloodwright-owner');
    let created = false;
    try {
      mkdirSync(candidate);
      created = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!reuse || !lstatSync(candidate, {throwIfNoEntry:false})?.isDirectory()) continue;
      if (!lstatSync(marker, {throwIfNoEntry:false})?.isFile()) continue;
      try {
        if (readFileSync(marker, 'utf8') !== owner) continue;
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
    }
    if (reuse) {
      // Claim the filesystem identity before publishing the marker. Other
      // workers cannot reuse an unmarked directory or take the same claim.
      const identity = lstatSync(candidate, {bigint:true, throwIfNoEntry:false});
      if (!identity?.isDirectory()) continue;
      const {dev, ino} = identity;
      const claim = join(project.claimDir, 'output-' + dev + '-' + ino);
      try { writeFileSync(claim, owner, {flag:'wx'}); }
      catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!created) continue;
        // A newly created directory can recycle an inode removed by this run.
      }
      if (created) writeFileSync(marker, owner, {flag:'wx'});
    }
    if (created) info._ownOutput = candidate;
    return candidate;
  }
}

// Only unnamed screenshots use the configured type.
export function screenshotExtension(info) {
  const type = info.project?.expect?.toHaveScreenshot?.type ?? 'png';
  if (type !== 'png' && type !== 'webp')
    throw Error('config.expect.toHaveScreenshot.type must be one of "png" or "webp"');
  return '.' + type;
}

export function snapshotTemplate({project}, kind) {
  const matcher = {screenshot:'toHaveScreenshot', aria:'toMatchAriaSnapshot'}[kind];
  return project?.expect?.[matcher]?.pathTemplate || project?.snapshotPathTemplate;
}

// An optional character before a token, as in {-projectName}, is a separator.
// It disappears with an empty project name, suffix or extension.
function expandTemplate(template, info, arg, ext) {
  const {project} = info;
  const file = relative(project.testDir, info.file);
  const {dir, base, name} = parse(file);
  const optional = {projectName:sanitize(project.name), snapshotSuffix:info.snapshotSuffix, ext};
  const values = {...optional, testDir:project.testDir, snapshotDir:project.snapshotDir, testFileDir:dir,
    platform:process.platform, testName:testName(info), testFileBaseName:name, testFileName:base, testFilePath:file, arg};
  const token = new RegExp('\\{(.)?(' + Object.keys(values).join('|') + ')\\}', 'g');
  return resolve(project.configDir, template.replace(token, (_, lead = '', key) =>
    Object.hasOwn(optional, key) && !values[key] ? '' : lead + values[key]));
}

export function snapshotFile(info, args) {
  const options = typeof args.at(-1) === 'object' ? args.pop() : {};
  const kind = options?.kind ?? 'snapshot';
  if (!['snapshot', 'screenshot', 'aria'].includes(kind))
    throw Error('testInfo.snapshotPath: unknown kind "' + kind + '"');
  if (kind === 'screenshot' && (!args.length || (args.length === 1 && args[0] === '')))
    args = [nextSnapshotName(info, screenshotExtension(info))];
  if (!args.length || args.some(part => typeof part !== 'string')) throw TypeError('Expected a snapshot name');
  const file = args.length === 1 ? sanitizeName(args[0]) : join(...args);
  const ext = snapshotExtension(file);
  const stem = file.slice(0, file.length - ext.length);
  const outside = () => Error('Snapshot path must be inside the snapshot directory');
  const template = snapshotTemplate(info, kind);
  let path;
  if (template) {
    if (stem === '..' || stem.startsWith('..' + sep)) throw outside();
    path = expandTemplate(template, info, stem, ext);
  } else {
    const suffix = kind === 'aria' ? [] : [info.project?.name, info.snapshotSuffix].filter(Boolean).map(fileLabel);
    const root = resolve(info.snapshotDir ?? info.file + '-snapshots');
    path = resolve(root, [stem, ...suffix].join('-') + ext);
    if (!path.startsWith(root + sep)) throw outside();
  }
  return info._localFile ? info._localFile(path) : path;
}

export function saveAttachment(info, name, {path, body, contentType} = {}) {
  if (typeof name !== 'string') throw TypeError('"name" should be string.');
  if (path !== undefined && body !== undefined) throw Error('Exactly one of "path" and "body" must be specified');
  if (path !== undefined) {
    const ext = extname(path);
    const source = path && info._localFile ? info._localFile(path) : path;
    const stat = lstatSync(source, {throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw Error('Expected an attachment file');
    const folder = info.outputPath('attachments');
    const target = join(folder, fileLabel(name) + '-' + fileHash(path) + ext);
    if (info._localFile) info._localFile(target);
    if (lstatSync(folder, {throwIfNoEntry:false})?.isSymbolicLink())
      throw Error('Expected a regular attachment directory');
    mkdirSync(folder, {recursive:true});
    if (lstatSync(target, {throwIfNoEntry:false})?.isSymbolicLink())
      throw Error('Expected a regular attachment destination');
    // Copy before teardown can remove the original file. This also keeps
    // synchronous snapshot matchers' attachments visible immediately.
    copyFileSync(source, target);
    return {name, path:target, contentType:contentType ?? mime[ext.toLowerCase()] ?? 'application/octet-stream'};
  }
  if (body === undefined) return {name, contentType:'text/plain'};
  if (typeof body !== 'string' && !Buffer.isBuffer(body))
    throw TypeError('Expected an attachment body to be a string or Buffer');
  const type = contentType ?? (typeof body === 'string' ? 'text/plain' : 'application/octet-stream');
  return {name, contentType:type, body:Buffer.from(body)};
}
