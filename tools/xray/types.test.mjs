import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { surface, compare } from './types.mjs';

test('distinguish inherited, optional, overloaded, union, missing and renamed declarations',t=>{
  const dir=mkdtempSync(join(tmpdir(),'xray-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  function read(name,text) {
    const path=join(dir,name+'.d.ts');
    writeFileSync(path,text);
    return surface([path]);
  }
  const expected=read('expected',`
    export interface Page {
      click(options?: {timeout?:number;signal?:AbortSignal}):Promise<void>;
      click(value:string):Promise<void>;
      on(event:'close'|'new',fn:()=>void):this;
      tag(options:{url?:string; content?: string}):void;
      missing():void;
    }
    export interface NoPeer { action():void }
  `);
  const actual=read('actual',`
    interface Base { click(options?:{timeout?:number}):void }
    interface Example extends Base {
      on<K extends keyof {close:string}>(event:K,fn:()=>void):this;
      tag(options:{url:string}|{content:string}):void;
    }
    export { Example as Page }
  `);
  const {members,missingTypes}=compare(expected,actual);
  const byId=id=>members.find(m=>m.id===id);
  assert.deepEqual(missingTypes,['NoPeer']);
  assert.deepEqual(byId('Page.click').options,[{index:0,field:'signal'}]);
  assert.ok(byId('Page.click').issues.includes('return-type'));
  assert.ok(byId('Page.click').issues.includes('overloads'));
  assert.deepEqual(byId('Page.tag').options,[]);
  assert.deepEqual(byId('Page.on').events,['new']);
  assert.deepEqual(byId('Page.missing').issues,['missing-member']);
  assert.deepEqual(byId('NoPeer.action').issues,['unmatched-type']);
});
