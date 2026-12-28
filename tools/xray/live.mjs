// Fixed offline fixtures only. No tests or scripts from the reference checkout.
import { realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import * as blood from '../../client/index.js';

const reference = createRequire(new URL('../../bench/package.json',import.meta.url))('playwright-core');
const engine = process.argv[2];
const path = process.env[engine.toUpperCase()];
if (!path || !['chromium','firefox','webkit'].includes(engine)) throw Error('Missing engine executable');
const options = {executablePath:realpathSync(path)};
const methods = obj => {
  const keys = new Set();
  for (let p=obj; p && p!==Object.prototype; p=Object.getPrototypeOf(p))
    for (const [k,v] of Object.entries(Object.getOwnPropertyDescriptors(p)))
      if (!k.startsWith('_') && k!=='constructor' && typeof v.value==='function') keys.add(k);
  return [...keys].sort();
};
async function run(api) {
  const launch = api===reference && engine==='chromium' ? {...options,chromiumSandbox:true} : options;
  const browser = await api[engine].launch(launch);
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<title>Local</title><label>City<input></label><button>Save</button><button>Undo</button>');
    const input = page.getByLabel('City');
    const objects = {BrowserType:api[engine], Browser:browser, BrowserContext:context, Page:page,
      Frame:page.mainFrame(), Locator:input, FrameLocator:page.frameLocator('iframe'), Keyboard:page.keyboard,
      Mouse:page.mouse, Touchscreen:page.touchscreen, Tracing:context.tracing, APIRequestContext:context.request};
    const surface = Object.fromEntries(Object.entries(objects).map(([k,v])=>[k,v ? methods(v) : []]));
    const observations = {};
    async function probe(name,fn) {
      try { observations[name]={value:await fn()}; }
      catch (e) { observations[name]={error:e.name,message:e.message.split('\n')[0]}; }
    }
    await probe('Page.title',()=>page.title());
    await probe('Locator.count',()=>page.getByRole('button').count());
    await probe('Locator.fill',async()=>{ await input.fill('Köln'); return input.inputValue(); });
    await probe('Page.evaluate',()=>page.evaluate(v=>({text:v,n:[1,true,null]}),'ü'));
    await probe('Page.on:console',async()=>{
      const values=[];
      const listener=m=>values.push([m.type(),m.text()]);
      page.on('console',listener);
      try { await page.evaluate(()=>console.log('xray')); await page.waitForTimeout(80); return [...values]; }
      finally { page.off('console',listener); }
    });
    await probe('Locator.click:strict',()=>page.getByRole('button').click({timeout:500}));
    await probe('Locator.waitFor:timeout',()=>page.locator('#absent').waitFor({timeout:100}));
    await probe('Locator.waitFor:signal',()=>input.waitFor({timeout:500,signal:AbortSignal.abort()}));
    // Difference between a missing declaration and an ignored option.
    for (const [id,fn] of [
      ['Locator.click',opts=>page.getByRole('button').first().click(opts)],
      ['Locator.fill',opts=>input.fill('Berlin',opts)],
      ['Page.waitForSelector',opts=>page.waitForSelector('input',opts)],
      ['Locator.textContent',opts=>input.textContent(opts)],
      ['Page.getAttribute',opts=>page.getAttribute('input','id',opts)],
    ]) await probe(id+':signal',async()=>{
      await fn({timeout:750,signal:AbortSignal.abort()});
      return 'resolved';
    });
    await probe('Locator.inputValue:after-abort',()=>input.inputValue());
    for (const method of ['get','post','patch','put','head','delete','fetch']) {
      await probe('APIRequestContext.'+method+':signal',()=>
        context.request[method]('about:blank',{signal:AbortSignal.abort()}));
    }
    await probe('BrowserContext.pages',()=>context.pages().length);
    await probe('BrowserContext.backgroundPages',()=>context.backgroundPages().length);
    await probe('BrowserContext.serviceWorkers',()=>context.serviceWorkers().length);
    await probe('Locator.normalize',async()=>{
      const target = await page.locator('button').first().normalize();
      return {code:target.toString(), text:await target.textContent()};
    });
    await context.close();
    return {surface,observations};
  } finally { await browser.close(); }
}
const pw=await run(reference), bw=await run(blood);
const absent=[],extra=[];
for (const [owner,names] of Object.entries(pw.surface)) {
  for (const name of names) if (!bw.surface[owner].includes(name)) absent.push(owner+'.'+name);
  for (const name of bw.surface[owner]) if (!names.includes(name)) extra.push(owner+'.'+name);
}
const probes=Object.entries(pw.observations).map(([id,left])=>{
  const right=bw.observations[id];
  const expectedError=id.endsWith(':signal') || ['Locator.click:strict','Locator.waitFor:timeout'].includes(id);
  const valid=id.endsWith(':signal') ? left.error==='AbortError' :
    id.endsWith(':timeout') ? left.error==='TimeoutError' :
    expectedError ? left.message?.includes('strict mode violation') : !left.error;
  const status=!valid ? 'invalid-reference' : isDeepStrictEqual(left,right) ? 'match' :
    left.error && left.error===right.error ? 'message-difference' : 'difference';
  return {id,status,reference:left,blood:right};
});
writeFileSync(process.argv[3],JSON.stringify({engine,executable:options.executablePath, surfaces:{playwright:pw.surface,bloodwright:bw.surface},absent,extra,probes}));
