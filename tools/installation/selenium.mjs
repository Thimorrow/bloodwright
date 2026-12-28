// Fixtures for the pinned installation/connect-to-selenium.spec.ts. Each command
// of the spec is matched exactly. The download scripts run unchanged against an
// installed Bloodwright package. The inner suite runs in the Blood runner.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { _baseTest } from '../../client/test.js';

const root = resolve(import.meta.dirname, '../..');
const reference = join(root, '.reference/playwright');
const scripts = join(reference, 'tests/installation/fixture-scripts');
const innerSpec = '.reference/playwright/tests/library/browsertype-launch-selenium.spec.ts';
// Both release files are executed, so only accept the known ones.
const jars = {
  'selenium-server-4.11.0.jar':'e8060ad9864e8b4c0ee07b707fefb657cb21b59430002cf6e855b9a7f4c84b11',
  'selenium-server-standalone-3.141.59.jar':'acf71b77d1b66b55db6fb0bed6d8bae2bbd481311bcbedfeff472c0d15e8f3cb',
};

function run(command, args, {cwd, env = {}, onStdout}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {cwd, env:{PATH:dirname(process.execPath) + ':' + process.env.PATH, ...env}, stdio:['ignore', 'pipe', 'pipe']});
    let output = '';
    const collect = data => { output += data; };
    child.stdout.on('data', onStdout ?? collect);
    child.stderr.on('data', collect);
    child.once('error', reject);
    child.once('close', (code, signal) => code === 0 ? resolve(output) :
      reject(Error(`${basename(command)} ${args.join(' ')} failed (${signal || code}):\n${output}`)));
  });
}

// A private package under the name which the original scripts require. It holds
// this checkout's client and native driver, and is never published.
export async function packCore(directory) {
  const stage = join(directory, 'package');
  mkdirSync(join(stage, 'native'), {recursive:true});
  cpSync(join(root, 'client'), join(stage, 'client'), {recursive:true, filter:path => path !== join(root, 'client/test')});
  copyFileSync(join(root, 'form-test'), join(stage, 'native/form-test'));
  copyFileSync(join(root, 'package.blood'), join(stage, 'package.blood'));
  chmodSync(join(stage, 'native/form-test'), 0o755);
  writeFileSync(join(stage, 'index.cjs'),
    "process.env.BLOOD_DRIVER ??= require('node:path').join(__dirname, 'native/form-test');\nmodule.exports = require('./client/index.js');\n");
  writeFileSync(join(stage, 'package.json'), JSON.stringify({name:'playwright-core', version:'1.66.1', private:true, main:'index.cjs'}));
  const tarball = join(directory, 'playwright-core.tgz');
  await run('tar', ['-czf', tarball, '-C', directory, 'package'], {cwd:directory});
  return tarball;
}

export const test = _baseTest.extend({
  tmpWorkspace:async ({}, use) => {
    const workspace = mkdtempSync(join(realpathSync(tmpdir()), 'blood-selenium-'));
    for (const file of ['download-chromedriver.js', 'download-selenium.js']) copyFileSync(join(scripts, file), join(workspace, file));
    writeFileSync(join(workspace, 'package.json'), '{"private":true}');
    try { await use(workspace); }
    finally { rmSync(workspace, {recursive:true, force:true, maxRetries:5}); }
  },
  exec:async ({tmpWorkspace}, use, testInfo) => {
    const seleniumPath = join(tmpWorkspace, 'selenium');
    const output = testInfo.outputPath('tmp-test-results');
    const cwd = tmpWorkspace;
    const commands = {
      async 'npm i playwright-core'() {
        const tarball = await packCore(mkdtempSync(join(tmpWorkspace, 'pack-')));
        return run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
          '--cache', join(tmpWorkspace, 'npm-cache'), tarball], {cwd});
      },
      [`node download-chromedriver.js ${tmpWorkspace}`]:() => run(process.execPath, ['download-chromedriver.js', tmpWorkspace], {cwd}),
      async [`node download-selenium.js ${seleniumPath}`]() {
        const result = await run(process.execPath, ['download-selenium.js', seleniumPath], {cwd});
        for (const [name, expected] of Object.entries(jars)) {
          const actual = createHash('sha256').update(readFileSync(join(seleniumPath, name))).digest('hex');
          if (actual !== expected) throw Error(`Unexpected checksum of ${name}: ${actual}`);
        }
        return result;
      },
      async [`npm run test -- --reporter=list selenium.spec --output=${output}`](options) {
        const expected = {PWTEST_CHROMEDRIVER:join(tmpWorkspace, 'chromedriver'), PWTEST_SELENIUM:seleniumPath};
        if (resolve(options.cwd) !== reference || JSON.stringify(options.env) !== JSON.stringify(expected)) throw Error('Unexpected Selenium suite options');
        mkdirSync(output, {recursive:true});
        let report = '';
        // Reused hosts have distinct worker indexes. The spec derives its ports from them.
        await run(join(root, 'runner/runner'), ['--browser', 'all', '--workers', '2', '--reuse-browser', '--json', '--timeout', '30000',
          '--forbid-only', '--last-failed-file', join(output, 'last-run.json'), innerSpec], {cwd:root, env:{...process.env, ...expected}, onStdout:data => { report += data; }});
        if (process.env.PWTEST_INSTALLATION_REPORT) writeFileSync(process.env.PWTEST_INSTALLATION_REPORT, report);
        return report;
      },
    };
    await use(async (command, options = {}) => {
      if (!Object.hasOwn(commands, command)) throw Error('Unexpected installation command: ' + command);
      return commands[command](options);
    });
  },
});
