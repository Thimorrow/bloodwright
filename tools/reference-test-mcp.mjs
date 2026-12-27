// Stdio MCP server for Playwright-style test planning, generation and debugging,
// backed by the native Blood runner. It runs the project's tests and config, so
// use it only with reviewed, trusted projects.
//   node tools/reference-test-mcp.mjs [--config=PATH] [--root=PATH]
import { fork } from 'node:child_process';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const string = {type:'string'}, number = {type:'number'}, boolean = {type:'boolean'};
const array = items => ({type:'array', items});
const object = (properties, required = []) => ({type:'object', properties, required});

const setupProperties = {project:string, seedFile:string};
const planProperties = {
  overview:string,
  suites:array(object({name:string, seedFile:string, tests:array(object({name:string, file:string,
    steps:array(object({perform:string, expect:array(string)}, ['expect']))}, ['name','file','steps']))},
  ['name','seedFile','tests'])),
};

const testTools = [
  ['planner_save_plan', 'Save the test plan as a markdown file', object({...planProperties, name:string, fileName:string}, ['overview','suites','name','fileName'])],
  ['planner_setup_page', 'Setup the page for test planning', object(setupProperties)],
  ['planner_submit_plan', 'Submit the test plan to the test planner', object(planProperties, ['overview','suites'])],
  ['generator_setup_page', 'Setup the page for test generation', object({plan:string, ...setupProperties}, ['plan'])],
  ['generator_read_log', 'Retrieve the performed test log', object({})],
  ['generator_write_test', 'Write the generated test to the test file', object({fileName:string, code:string}, ['fileName','code'])],
  ['test_list', 'List tests', object({})],
  ['test_run', 'Run tests', object({locations:array(string), projects:array(string)})],
  ['test_debug', 'Debug single test', object({test:object({id:string, title:string}, ['id','title'])}, ['test'])],
];

const target = {element:string, target:string};
// The third column marks actions, inputs and assertions, which take an intent.
const browserTools = [
  ['browser_click', object({...target, doubleClick:boolean, button:{enum:['left','middle','right']}, modifiers:array(string)}, ['target']), true],
  ['browser_close', object({}), true],
  ['browser_console_messages', object({level:{enum:['error','warning','info','debug']}}), false],
  ['browser_drag', object({startElement:string, startTarget:string, endElement:string, endTarget:string}, ['startTarget','endTarget']), true],
  ['browser_evaluate', object({function:string, ...target}, ['function']), true],
  ['browser_file_upload', object({...target, paths:array(string)}, ['target']), true],
  ['browser_fill_form', object({fields:array(object({name:string, type:string, target:string, value:string}, ['target','type','value']))}, ['fields']), true],
  ['browser_generate_locator', object(target, ['target']), false],
  ['browser_handle_dialog', object({accept:boolean, promptText:string}, ['accept']), true],
  ['browser_hover', object(target, ['target']), true],
  ['browser_mouse_click_xy', object({x:number, y:number}, ['x','y']), true],
  ['browser_mouse_drag_xy', object({startX:number, startY:number, endX:number, endY:number}, ['startX','startY','endX','endY']), true],
  ['browser_mouse_move_xy', object({x:number, y:number}, ['x','y']), true],
  ['browser_navigate', object({url:string}, ['url']), true],
  ['browser_navigate_back', object({}), true],
  ['browser_network_requests', object({}), false],
  ['browser_press_key', object({key:string}, ['key']), true],
  ['browser_press_sequentially', object({text:string, submit:boolean}, ['text']), true],
  ['browser_resize', object({width:number, height:number}, ['width','height']), true],
  ['browser_run_code_unsafe', object({code:string}), true],
  ['browser_select_option', object({...target, values:array(string)}, ['target','values']), true],
  ['browser_snapshot', object({target:string}), false],
  ['browser_tabs', object({action:{enum:['list','new','select','close']}, index:number}, ['action']), true],
  ['browser_take_screenshot', object({}), false],
  ['browser_type', object({...target, text:string, submit:boolean, slowly:boolean}, ['target','text']), true],
  ['browser_verify_element_visible', object({role:string, accessibleName:string}, ['role','accessibleName']), true],
  ['browser_verify_list_visible', object({...target, items:array(string)}, ['target','items']), true],
  ['browser_verify_text_visible', object({text:string}, ['text']), true],
  ['browser_verify_value', object({type:string, ...target, value:string}, ['type','target','value']), true],
  ['browser_wait_for', object({time:number, text:string, textGone:string}), false],
];

export const tools = [
  ...testTools.map(([name, description, inputSchema]) => ({name, description, inputSchema})),
  ...browserTools.map(([name, schema, intent]) => ({
    name, description:'Run ' + name.slice(8).replaceAll('_', ' ') + ' on the paused test page',
    inputSchema:intent ? object({...schema.properties, intent:{type:'string', description:'The intent of the call, for example the test step description'}},
      [...schema.required, 'intent']) : schema,
  })),
];

function validate(value, schema, path) {
  if (schema.enum) {
    if (!schema.enum.includes(value)) throw Error(`Invalid value for ${path}`);
    return;
  }
  const kind = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (kind !== schema.type) throw Error(`Expected ${schema.type} for ${path}`);
  if (kind === 'array') value.forEach((item, i) => validate(item, schema.items, `${path}[${i}]`));
  if (kind === 'object') {
    for (const key of schema.required) if (value[key] === undefined) throw Error(`Missing ${path}.${key}`);
    for (const [key, item] of Object.entries(value))
      if (item !== undefined && Object.hasOwn(schema.properties, key)) validate(item, schema.properties[key], `${path}.${key}`);
  }
}

const textResult = (text, extra) => ({content:[{type:'text', text}], ...extra});
const errorResult = text => textResult(text, {isError:true});

const BEST_PRACTICES = `
# Best practices
- Do not improvise, do not add directives that were not asked for
- Use clear, descriptive assertions to validate the expected behavior
- Use reliable locators from this log
- Use local variables for locators that are used multiple times
- Use Playwright waiting assertions and best practices from this log
- NEVER! use page.waitForLoadState()
- NEVER! use page.waitForNavigation()
- NEVER! use page.waitForTimeout()
- NEVER! use page.evaluate()
`;

// A write target must stay in the workspace without passing through a link.
function workspaceFile(root, name) {
  const path = resolve(root, name);
  const inner = relative(root, path);
  if (!inner || inner === '..' || inner.startsWith('..' + sep) || isAbsolute(inner)) return;
  for (let part = path; part !== root; part = dirname(part))
    if (lstatSync(part, {throwIfNoEntry:false})?.isSymbolicLink()) return;
  return path;
}

export function createServer({configPath, root, cwd = process.cwd(), write}) {
  cwd = realpathSync(cwd);
  let workspace = root ? realpathSync(root) : undefined;
  let host, project, journal, sequence = 0, snapshots = 0, initialized = false, rootsCapability = false, rootsPromise;
  const requests = new Map();
  const cancelled = new Set();
  let queue = Promise.resolve();

  // Test runs and tool calls on the paused page are strictly ordered.
  const serialize = (id, fn) => {
    const next = queue.then(() => cancelled.has(id) ? undefined : fn());
    queue = next.catch(() => {});
    return next;
  };

  async function roots() {
    if (workspace || !rootsCapability) return workspace ?? cwd;
    rootsPromise ??= new Promise((ok, fail) => {
      const id = 'roots-' + ++sequence;
      const timer = setTimeout(() => fail(Error('roots/list timed out')), 5000);
      requests.set(id, result => { clearTimeout(timer); ok(result); });
      write({jsonrpc:'2.0', id, method:'roots/list'});
    });
    const uri = (await rootsPromise)?.roots?.[0]?.uri;
    workspace = uri?.startsWith('file:') ? realpathSync(fileURLToPath(uri)) : cwd;
    return workspace;
  }

  async function stopHost() {
    const current = host;
    if (!current) return;
    host = undefined;
    current.send({type:'stop'});
    const timer = setTimeout(() => current.send({type:'abort'}), 2000);
    const killer = setTimeout(() => current.kill(), 3000);
    await current.closed;
    clearTimeout(timer);
    clearTimeout(killer);
  }

  // Returns the run's result. A paused run keeps its host for browser tools.
  async function run(id, request) {
    await stopHost();
    const env = {...process.env};
    delete env.NODE_OPTIONS;
    const child = fork(new URL('./reference-test-mcp-host.mjs', import.meta.url), [],
      {cwd, env, execArgv:[], stdio:['ignore','ignore','pipe','ipc']});
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-65536); });
    child.calls = new Map();
    child.send = (send => message => { if (child.connected) send.call(child, message, () => {}); })(child.send);
    return await new Promise(resolveRun => {
      let settled = false, seed;
      const finish = value => {
        if (settled) return;
        settled = true;
        requests.delete('cancel:' + id);
        resolveRun({...value, seed});
      };
      child.closed = new Promise(done => child.once('close', (code, signal) => {
        for (const reply of child.calls.values()) reply({error:'The test host exited'});
        child.calls.clear();
        if (host === child) host = undefined;
        finish({error:'Error: test host exited (' + (signal ?? code) + ')\n' + stderr});
        done();
      }));
      child.on('error', error => finish({error:String(error)}));
      child.on('message', message => {
        if (message.type === 'config') project = message;
        else if (message.type === 'seed') seed = {file:message.file, content:message.content};
        else if (message.type === 'result') finish({status:message.status, output:message.output});
        else if (message.type === 'error') finish({error:message.message});
        else if (message.type === 'browser-result') {
          child.calls.get(message.id)?.(message.result);
          child.calls.delete(message.id);
        }
      });
      host = child;
      requests.set('cancel:' + id, () => child.send({type:'abort'}));
      child.send({type:'start', cwd, root:workspace, configPath, ...request});
    }).then(async result => {
      if (result.status !== 'paused' && host === child) {
        host = undefined;
        await child.closed;
      }
      return result;
    });
  }

  async function browser(name, args) {
    if (name === 'browser_file_upload' && args.paths) {
      const base = await roots();
      const paths = args.paths.map(path => workspaceFile(base, path));
      if (paths.includes(undefined)) return errorResult('Error: Upload paths must be inside the workspace');
      args = {...args, paths};
    }
    const current = host;
    if (!current) return errorResult('Error: Must setup test before interacting with the page');
    const id = ++sequence;
    const timer = setTimeout(() => {
      current.calls.get(id)?.({error:'Browser tool timed out'});
      current.calls.delete(id);
    }, 30000);
    const reply = await new Promise(done => {
      current.calls.set(id, done);
      current.send({type:'browser', id, name, args});
    });
    clearTimeout(timer);
    if (reply.error !== undefined) return errorResult('### Error\n' + reply.error);
    if (reply.modal) return textResult('### Modal state\n' + reply.modal);
    const sections = [...reply.sections];
    if (reply.inline !== undefined) sections.push(['Snapshot', '```yaml\n' + reply.inline + '\n```']);
    else if (reply.snapshot !== undefined) {
      const file = `page-${process.pid}-${++snapshots}.yml`;
      writeFileSync(join(cwd, file), reply.snapshot, {flag:'wx', mode:0o600});
      sections.push(['Snapshot', `[Snapshot](${file})`]);
    }
    const code = sections.find(([title]) => title === 'Ran Playwright code')?.[1];
    if (journal && typeof args.intent === 'string' && args.intent && code)
      journal.steps.push({title:args.intent, code:code.replace(/^```js\n/, '').replace(/\n```$/, '')});
    const result = textResult(sections.map(([title, body]) => `### ${title}\n${body}`).join('\n'));
    if (reply.image) result.content.push({type:'image', data:reply.image, mimeType:'image/png'});
    return result;
  }

  async function setup(id, params) {
    const result = await run(id, {mode:'seed', seedFile:params.seedFile, project:params.project});
    if (result.error) return {response:errorResult(result.error)};
    let {output} = result;
    if (result.status === 'passed') output += '\nError: seed test not found.';
    else if (result.status !== 'paused') output += '\nError while running the seed test.';
    return {seed:result.seed, response:textResult(output, {isError:result.status !== 'paused'})};
  }

  const needsJournal = () => {
    if (!journal) throw Error('Please setup page using "generator_setup_page" first.');
  };

  const handlers = {
    async test_list(id) {
      const result = await run(id, {mode:'list'});
      return result.error ? errorResult(result.error) : textResult(result.output);
    },
    async test_run(id, {locations, projects}) {
      const result = await run(id, {mode:'run', locations, projects});
      return result.error ? errorResult(result.error) : textResult(result.output);
    },
    async test_debug(id, {test}) {
      const result = await run(id, {mode:'debug', testId:test.id});
      if (result.error) return errorResult(result.error);
      return textResult(result.output, {isError:result.status !== 'paused' && result.status !== 'passed'});
    },
    async planner_setup_page(id, params) {
      return (await setup(id, params)).response;
    },
    async generator_setup_page(id, params) {
      journal = undefined;
      const {seed, response} = await setup(id, params);
      if (seed) journal = {plan:params.plan, seed, steps:[]};
      return response;
    },
    async generator_read_log() {
      needsJournal();
      const base = project?.rootPath ?? cwd;
      return textResult([
        '# Plan', journal.plan,
        '# Seed file: ' + relative(base, journal.seed.file).replaceAll('\\', '/'),
        '```ts', journal.seed.content, '```',
        '# Steps', journal.steps.map(step => `### ${step.title}\n\`\`\`ts\n${step.code}\n\`\`\``).join('\n\n'),
        BEST_PRACTICES,
      ].join('\n\n'));
    },
    async generator_write_test(id, {fileName, code}) {
      needsJournal();
      const file = workspaceFile(project.rootPath, fileName);
      const inside = dir => file === dir || file?.startsWith(dir + sep);
      if (!file || !project.testDirs.some(inside))
        throw Error('Test file did not match any of the test dirs: ' +
          project.testDirs.map(dir => relative(project.rootPath, dir).replaceAll('\\', '/')).join(', '));
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, code);
      return textResult('### Result\nTest written to ' + fileName);
    },
    async planner_submit_plan(id, params) {
      return textResult(JSON.stringify(params, null, 2));
    },
    async planner_save_plan(id, params) {
      const lines = [`# ${params.name}`, '', '## Application Overview', '', params.overview, '', '## Test Scenarios'];
      params.suites.forEach((suite, i) => {
        lines.push('', `### ${i + 1}. ${suite.name}`, '', `**Seed:** \`${suite.seedFile}\``);
        suite.tests.forEach((test, j) => {
          lines.push('', `#### ${i + 1}.${j + 1}. ${test.name}`, '', `**File:** \`${test.file}\``, '', '**Steps:**');
          test.steps.forEach((step, k) => {
            lines.push(`  ${k + 1}. ${step.perform ?? '-'}`, ...step.expect.map(text => `    - expect: ${text}`));
          });
        });
      });
      const file = workspaceFile(await roots(), params.fileName);
      if (!file) throw Error('Plan file name must be a relative path inside the workspace: ' + params.fileName);
      mkdirSync(dirname(file), {recursive:true});
      writeFileSync(file, lines.join('\n') + '\n');
      return textResult('Test plan saved to ' + params.fileName);
    },
  };

  async function callTool(id, {name, arguments:args = {}}) {
    const tool = tools.find(item => item.name === name);
    if (!tool) throw {code:-32602, message:'Unknown tool: ' + name};
    return await serialize(id, async () => {
      try {
        validate(args, tool.inputSchema, 'arguments');
        await roots();
        if (Object.hasOwn(handlers, name)) return await handlers[name](id, args);
        return await browser(name, args);
      } catch (error) {
        return errorResult(String(error));
      }
    });
  }

  async function handle(message) {
    const {id, method, params = {}} = message;
    if (method === undefined) {
      const reply = requests.get(id);
      if (reply) { requests.delete(id); reply(message.result); }
      else if (!('result' in message) && !('error' in message))
        write({jsonrpc:'2.0', id:id ?? null, error:{code:-32600, message:'Invalid Request'}});
      return;
    }
    if (id === undefined) {
      if (method === 'notifications/cancelled') {
        cancelled.add(params.requestId);
        requests.get('cancel:' + params.requestId)?.();
      }
      return;
    }
    try {
      let result;
      if (method === 'initialize') {
        if (initialized) throw {code:-32600, message:'Already initialized'};
        initialized = true;
        rootsCapability = !!params.capabilities?.roots;
        const supported = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
        result = {protocolVersion:supported.includes(params.protocolVersion) ? params.protocolVersion : supported[0],
          capabilities:{tools:{}}, serverInfo:{name:'playwright-blood', version:'0.1.0'}};
      } else if (method === 'ping') result = {};
      else if (!initialized) throw {code:-32002, message:'Not initialized'};
      else if (method === 'tools/list') result = {tools};
      else if (method === 'tools/call') result = await callTool(id, params);
      else throw {code:-32601, message:'Method not found'};
      // A cancelled request never receives a response.
      if (!cancelled.delete(id)) write({jsonrpc:'2.0', id, result});
    } catch (error) {
      write({jsonrpc:'2.0', id, error:{code:error.code ?? -32603, message:error.message ?? String(error)}});
    }
  }

  return {
    handle,
    async close() {
      await stopHost();
    },
  };
}

if (import.meta.main) {
  const {values} = parseArgs({options:{config:{type:'string'}, root:{type:'string'}, headless:{type:'boolean'}, caps:{type:'string'}}});
  const write = message => process.stdout.write(JSON.stringify(message) + '\n');
  const server = createServer({configPath:values.config, root:values.root, write});
  const lines = createInterface({input:process.stdin, crlfDelay:Infinity});
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { return write({jsonrpc:'2.0', id:null, error:{code:-32700, message:'Parse error'}}); }
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0')
      return write({jsonrpc:'2.0', id:null, error:{code:-32600, message:'Invalid Request'}});
    void server.handle(message);
  });
  lines.on('close', () => server.close().finally(() => process.exit(0)));
}
