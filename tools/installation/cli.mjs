#!/usr/bin/env node
import { cpSync, lstatSync, mkdirSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { builds, cache, configure, directory, install } from 'playwright-core/browsers.mjs';
import manifest from './package.json' with {type:'json'};

const [command, ...args] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const version = manifest.version;
if (command === 'install' && import.meta.dirname.split('/').includes('_npx'))
  console.warn('To avoid unexpected behavior, please install your dependencies first with npm install.');
if (command === '--help' || command === '-h' || !command)
  console.log('Usage: ' + manifest.name + ' <install|uninstall|test|codegen> [options]');
else if (command === 'init-skills') {
  if (args.join(' ') !== '--loop agents') throw Error('Expected --loop agents');
  let dir = process.cwd();
  for (const part of ['.agents', 'skills']) {
    dir = join(dir, part);
    if (!existsSync(dir)) mkdirSync(dir);
    if (!lstatSync(dir).isDirectory()) throw Error('Expected a directory: ' + dir);
  }
  const name = 'playwright-component-testing';
  const dest = join(dir, name);
  mkdirSync(dest);
  cpSync(join(require.resolve('playwright-core/package.json'), '..', name), dest,
    {recursive:true, force:false, errorOnExist:true});
} else if (command === 'screenshot') {
  if (args.length !== 2) throw Error('Expected URL and output path');
  configure();
  const {chromium} = await import('playwright-core');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(args[0]);
    await page.screenshot({path:args[1]});
  } finally { await browser.close(); }
} else if (command === 'show-trace' && args[0] && !existsSync(args[0])) {
  throw Error('Trace file ' + args[0] + ' does not exist');
} else if (command === 'show-report' && !existsSync(args[0] || 'playwright-report')) {
  throw Error('No report found at "' + join(process.cwd(), args[0] || 'playwright-report') + '"');
} else if (command === 'codegen') {
  configure();
  const flag = args.find(arg => arg.startsWith('--browser='));
  const index = args.findIndex(arg => arg === '--browser' || arg === '-b');
  const engine = flag?.slice(10) ?? (index >= 0 ? args[index + 1] : 'chromium');
  const executable = {chromium:process.env.CHROMIUM, firefox:process.env.FIREFOX, webkit:process.env.WEBKIT}[engine];
  if (!args.includes('--help') && executable && !existsSync(executable)) {
    const commands = new Map([
      ['java', 'mvn exec:java -e -D exec.mainClass=com.microsoft.playwright.CLI -D exec.args="install"'],
      ['python', 'playwright install'],
      ['csharp', 'pwsh bin/Debug/netX/playwright.ps1 install'],
    ]);
    throw Error('Please run the following command to download new browsers:\n' +
      (commands.get(process.env.PW_LANG_NAME) ?? 'npx playwright install'));
  }
  const script = require.resolve('playwright-core/client/codegen-cli.mjs');
  process.execve(process.execPath, [process.execPath, script, ...args], process.env);
}
else if (command === '--version') console.log('Bloodwright Playwright API Version ' + version);
else if (command === 'install' && args.includes('--list')) {
  console.log('Bloodwright Playwright version: ' + version);
  if (existsSync(cache())) console.log(readdirSync(cache()).join('\n'));
} else if (command === 'install') {
  try { await install(args); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
else if (command === 'uninstall') {
  for (const name of Object.keys(builds)) rmSync(join(cache(), directory(name)), {recursive:true, force:true});
} else if (command === 'test') {
  if (manifest.name === 'playwright-core') throw Error('Please install @playwright/test package to run tests');
  configure();
  const root = import.meta.dirname;
  process.env.BLOOD_RUNNER = join(root, 'runner');
  const env = process.env;
  if (env.PLAYWRIGHT_JSON_OUTPUT_NAME) env.PLAYWRIGHT_JSON_OUTPUT_FILE ||= resolve(process.cwd(), env.PLAYWRIGHT_JSON_OUTPUT_NAME);
  // The native project CLI expects an explicit config. Expand the browser
  // matrix into named projects when the caller supplied an empty directory.
  if (args.some(arg => arg === '--trace' || arg.startsWith('--trace=')) &&
      !args.some(arg => arg === '-c' || arg === '--config' || arg.startsWith('--config=')) &&
      !readdirSync('.').some(file => /^playwright\.config\.[cm]?[jt]s$/.test(file))) {
    const file = join(process.env.TMPDIR, 'config-' + process.pid + '.mjs');
    writeFileSync(file, 'export default ' + JSON.stringify({testDir:process.cwd(), outputDir:join(process.cwd(), 'test-results')}), {flag:'wx'});
    args.unshift('-c', file);
  }
  const index = args.findIndex(arg => arg === '-c' || arg === '--config');
  if (index >= 0 && args[index + 1] === '.' && !readdirSync('.').some(file => /^playwright\.config\.[cm]?[jt]s$/.test(file))) {
    const browser = args.findIndex(arg => arg.startsWith('--browser='));
    const selected = browser < 0 ? 'chromium' : args.splice(browser, 1)[0].slice('--browser='.length);
    const names = selected === 'all' ? ['chromium','firefox','webkit'] : [selected];
    const projects = names.map(name => ({name, use:{browserName:name}}));
    const file = join(process.env.TMPDIR, 'config-' + process.pid + '.mjs');
    writeFileSync(file, 'export default ' + JSON.stringify({testDir:process.cwd(), projects}), {flag:'wx'});
    args[args.findIndex(arg => arg === '-c' || arg === '--config') + 1] = file;
  }
  const cli = require.resolve('playwright-core/client/project-cli.mjs');
  process.execve(process.execPath, [process.execPath, cli, process.cwd(), ...args], env);
} else throw Error('Unsupported Bloodwright command: ' + command);
