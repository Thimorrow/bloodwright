import {execFileSync} from 'node:child_process';
import {join, resolve} from 'node:path';
import {windowsEnvironment} from '../npm/windows.mjs';

const root = resolve(import.meta.dirname, '../..');
const env = {...process.env, BLOOD_NO_VERDICT_CACHE:'1'};
windowsEnvironment(env, root, env.PW_BROWSER_DIR || join(env.LOCALAPPDATA,'ms-playwright'));
for (const name of ['CHROMIUM','FIREFOX','WEBKIT'])
  if (!env[name]) throw Error('Missing ' + name + '. Install the pinned browsers first.');
for (const dir of ['runner','api','.'])
  execFileSync('blood', ['test'], {env, cwd:join(root,dir), stdio:'inherit', timeout:240000});
