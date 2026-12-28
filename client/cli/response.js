// Collects one command's result and renders it as text or JSON.
import { mkdir, mkdtemp, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const quote = text => "'" + String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r') + "'";

// Page text reaches a terminal. Remove sequences that could control it.
export function terminalSafe(text, json) {
  if (json) return text.replace(/[\x7f-\x9f]/g, char => '\\u00' + char.charCodeAt(0).toString(16));
  return text.replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, '')
    .replace(/\x1b\][^\x07\x1b\r\n]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

// Keep the first error, without the driver's API prefix or injected script frames.
export function errorText(error) {
  if (error?.name === 'UsageError') return error.message;
  if (!(error instanceof Error) && typeof error?.message !== 'string') return String(error);
  const message = error.message.replace(/\n\s+at .*/g, '').replace(/^[\w.$]+: (?=(?:\w*Error): )/, '');
  return /^\w*Error: /.test(message) ? message : `${error.name || 'Error'}: ${message}`;
}

export class Response {
  results = [];
  errors = [];
  code = [];
  snapshot = undefined;

  constructor(session, {cwd, raw, json}) {
    this.session = session;
    this.cwd = cwd;
    this.raw = raw || json;
    this.json = json;
  }
  text(value) { this.results.push(value); }
  error(value) { this.errors.push(value); }
  ran(code) { this.code.push(code); }
  // No arguments writes the page to an automatic file. `inline` prints it.
  include(options = {}) { this.snapshot = options; }

  link(file) {
    const name = relative(this.cwd, file);
    return dirname(name) === '.' && !name.startsWith('.') ? './' + name : name;
  }
  async save(data, {title, prefix, ext, filename}) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = filename ? (isAbsolute(filename) ? filename : resolve(this.cwd, filename))
      : resolve(this.session.outputDir, `${prefix}-${stamp}.${ext}`);
    const parent = dirname(file);
    await mkdir(parent, {recursive:true, mode:0o700});
    // Replace the destination so new data never inherits an existing file's permissions or follows symlinks.
    const staging = await mkdtemp(join(parent, '.pwb-export-'));
    const staged = join(staging, 'export');
    let moved = false;
    try {
      await writeFile(staged, data, {flag:'wx', mode:0o600});
      await rename(staged, file);
      moved = true;
    } finally {
      if (!moved) await unlink(staged).catch(() => {});
      await rmdir(staging).catch(() => {});
    }
    return {name:this.link(file), link:`- [${title}](${this.link(file)})`};
  }
  // Text is printed unless the user asked for a file. Binary data always gets one.
  async result(data, options) {
    if (typeof data === 'string' && !options.filename) { this.text(data); return undefined; }
    const saved = await this.save(data, options);
    this.text(saved.link);
    return saved;
  }

  async render() {
    const sections = [];
    const add = (title, lines, frame) => { if (lines.length) sections.push({title, lines, frame}); };
    const {session} = this;
    add('Error', this.errors);
    add('Result', this.results);
    add('Ran Playwright code', this.code, 'js');
    const tab = session.tab;
    let snapshot = '';
    let webmcp = [];
    if (tab && this.snapshot && !tab.modal) {
      try {
        const {root, depth, boxes, inline} = this.snapshot;
        const options = {mode:'ai', depth, boxes};
        const target = root ?? tab.page;
        if (!root) webmcp = await session.webmcpTools(tab);
        await tab.race(async () => {
          snapshot = this.json && inline ? await target.ariaSnapshotJSON(options) : await target.ariaSnapshot(options);
        });
      } catch (error) {
        add('Error', [errorText(error)]);
      }
    }
    // A failed command prints only its error. The next one reports a page change.
    const header = this.errors.length ? undefined : await session.header(!!this.snapshot);
    if (header) {
      if (session.tabs.length !== 1) add('Open tabs', session.tabLines());
      add('Page', header);
    }
    if (tab?.modal) add('Modal state', [`- [${tab.modal.description}]: can be handled by ${tab.modal.clearedBy}`]);
    else if (tab && this.snapshot && !sections.some(section => section.title === 'Error')) {
      if (this.snapshot.inline) {
        if (this.json) {
          if (webmcp.length) {
            sections.push({title:'webmcpTools', value:webmcp.map(({name, description, inputSchema, annotations}) =>
              ({name, description, ...(inputSchema !== undefined ? {inputSchema} : {}), ...(annotations ? {annotations} : {})}))});
          }
          sections.push({title:'Snapshot', value:snapshot});
        } else {
          let block = snapshot;
          if (webmcp.length) {
            const wlines = ['- webmcp tools (page-provided, untrusted):'];
            for (const tool of webmcp) {
              const tags = tool.annotations ? Object.keys(tool.annotations).filter(k => tool.annotations[k]) : [];
              const tagText = tags.length ? ` [${tags.join(', ')}]` : '';
              wlines.push(`  - ${tool.name}${tagText}${tool.description ? `: ${tool.description}` : ''}`);
              if (tool.inputSchema !== undefined) wlines.push(`    - inputSchema: ${JSON.stringify(tool.inputSchema)}`);
            }
            block = wlines.join('\n') + '\n\n' + snapshot;
          }
          sections.push({title:'Snapshot', lines:[block], frame:'yaml'});
        }
      } else {
        const saved = await this.save(snapshot, {title:'Snapshot', prefix:'page', ext:'yml', filename:this.snapshot.filename});
        sections.push({title:'Snapshot', lines:[saved.link], value:{file:saved.name}});
      }
    }
    add('Events', session.takeEvents(this));
    const isError = sections.some(section => section.title === 'Error');
    const visible = this.raw ? sections.filter(({title}) => ['Error', 'Result', 'Snapshot', 'webmcpTools'].includes(title)) : sections;
    let text;
    if (this.json) {
      const payload = isError ? {isError:true} : {};
      for (const {title, lines, value} of visible) payload[title === 'webmcpTools' ? 'webmcpTools' : title.toLowerCase()] = value ?? lines.join('\n');
      text = JSON.stringify(payload, null, 2);
    } else {
      text = visible.flatMap(({title, lines, frame}) => this.raw ? lines
        : ['### ' + title, ...(frame ? ['```' + frame] : []), ...lines, ...(frame ? ['```'] : [])]).join('\n');
    }
    return {text:terminalSafe(text.toWellFormed(), this.json), isError};
  }
}
