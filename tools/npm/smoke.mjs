// Exercise the actual archive outside the checkout, including npm's bin link.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname,'../..');
const cwd = mkdtempSync(join(tmpdir(),'bloodwright smoke '));
const bin = join(cwd,'node_modules/.bin/bloodwright');
const env = {...process.env, PW_BROWSER_DIR:process.env.PW_BROWSER_DIR || join(root,'.reference/browsers')};
for (const key of ['CHROMIUM','FIREFOX','WEBKIT','BLOOD_DRIVER']) delete env[key];
const options = {cwd,env,timeout:90000,encoding:'utf8'};
function run(...args) {
  const child = spawnSync(bin,args,options);
  if (child.error) throw child.error;
  const result = child.stdout + child.stderr;
  assert.equal(child.status,0,result);
  console.log(result.trim());
  return result;
}
try {
  writeFileSync(join(cwd,'package.json'),'{"private":true,"type":"module"}');
  for (const file of ['guest.spec.ts','fixture.html'])
    copyFileSync(join(root,'examples',file),join(cwd,file));
  execFileSync('npm',['install','--ignore-scripts','--no-fund','--no-audit','-D',
    join(root,'artifacts/bloodwright-0.1.4.tgz')],options);
  run('install','chromium');
  run('cli','--version');
  assert.equal(spawnSync(bin,['mcp','chromium','--origin','https://example.com:443'],options).status,2);
  assert.match(run('test','--browser','all','--workers','2','--reuse-browser','guest.spec.ts'), /6 passed, 0 failed/);
  writeFileSync(join(cwd,'playwright.config.ts'),"import {defineConfig} from '@playwright/test'; export default defineConfig({testDir:'.'});");
  assert.match(run('test','guest.spec.ts'), /2 passed, 0 failed/);
} finally {
  rmSync(cwd,{recursive:true,force:true});
}
