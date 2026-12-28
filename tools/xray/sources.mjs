import { isDeepStrictEqual } from 'node:util';
import ts from '../../bench/node_modules/typescript/lib/typescript.js';
import { readFileSync, readdirSync } from 'node:fs';
import { declarations, location } from './types.mjs';

const read = file=>readFileSync(file,'utf8');
const add = (map,key,value) => {
  if (!map.has(key)) map.set(key,new Set());
  map.get(key).add(value);
};
function visit(n, fn) { fn(n); ts.forEachChild(n,child=>visit(child,fn)); }
const receivers = {page:'Page', browser:'Browser', context:'BrowserContext', locator:'Locator',
  frame:'Frame', request:'APIRequestContext', test:'TestType', chromium:'BrowserType',
  firefox:'BrowserType', webkit:'BrowserType', elementHandle:'ElementHandle', route:'Route'};
function receiver(expr) {
  if (ts.isIdentifier(expr)) return receivers[expr.text];
  if (ts.isPropertyAccessExpression(expr) && expr.expression.getText()==='page')
    return {keyboard:'Keyboard',mouse:'Mouse',touchscreen:'Touchscreen'}[expr.name.text];
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) &&
      /^(locator|getBy\w+)$/.test(expr.expression.name.text)) return 'Locator';
}
export function scan(inventory) {
  const result = declarations();
  const reference = JSON.parse(read('.reference/playwright/packages/isomorphic/deviceDescriptorsSource.json'));
  const current = JSON.parse(read('client/third_party/device-descriptors.js').split('export const devices = ')[1].trim().replace(/;$/, ''));
  result.devices = {total:Object.keys(reference).length,
    missing:Object.keys(reference).filter(k=>!Object.hasOwn(current,k)),
    changed:Object.keys(reference).filter(k=>Object.hasOwn(current,k) && !isDeepStrictEqual(reference[k],current[k])),
    extra:Object.keys(current).filter(k=>!Object.hasOwn(reference,k))};
  const sites=new Map(), calls=new Map(), sends=new Map(), options=new Map(), warnings=[];
  const files = readdirSync('client',{recursive:true}).filter(p=>/\.m?js$/.test(p) &&
    !/^(test|third_party|node_modules)\//.test(p)).sort();
  for (const file of files) {
    const path='client/'+file;
    const source=ts.createSourceFile(path,read(path),ts.ScriptTarget.Latest,true);
    visit(source,n=>{
      if (ts.isMethodDeclaration(n) && n.body) {
        const name = n.name.getText();
        const owner = n.parent.name?.text;
        if (owner) add(sites,owner+'.'+name,location(n));
        if (!n.body.statements.length || (n.body.statements.length===1 && ts.isThrowStatement(n.body.statements[0])))
          warnings.push({site:location(n),name,kind:'empty-or-throws'});
      }
      if (ts.isBinaryExpression(n) && n.operatorToken.kind===ts.SyntaxKind.EqualsToken &&
          ts.isPropertyAccessExpression(n.left) && (ts.isArrowFunction(n.right)||ts.isFunctionExpression(n.right))) {
        const owner=receiver(n.left.expression);
        if (owner) add(sites,owner+'.'+n.left.name.text,location(n));
      }
      if (ts.isPropertyAccessExpression(n) && /^(options|opts|config)$/.test(n.expression.getText()))
        add(options,n.name.text,location(n));
      if (ts.isThrowStatement(n) && /unsupported|not (implemented|supported)|unavailable/i.test(n.getText()))
        warnings.push({site:location(n),kind:'restriction',text:n.getText().slice(0,200)});
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
          ['send','contextCommand','_command'].includes(n.expression.name.text)) {
        const arg=n.arguments[n.expression.name.text==='contextCommand'?1:0];
        if (arg && ts.isStringLiteralLike(arg)) add(sends,arg.text,location(n));
      }
    });
  }
  for (const [key,item] of Object.entries(inventory.items)) {
    if (!key.startsWith('spec:')) continue;
    const source=ts.createSourceFile(item.source,read('.reference/playwright/'+item.source),ts.ScriptTarget.Latest,true);
    visit(source,n=>{
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
      const owner=receiver(n.expression.expression);
      if (owner) add(calls,owner+'.'+n.expression.name.text,key.slice(5));
    });
  }
  for (const row of result.members) {
    row.implementationHints=[...(sites.get(row.id)??[])];
    row.specHints=[...(calls.get(row.id)??[])];
  }
  const dispatch=new Map();
  for (const file of readdirSync('.').filter(p=>!p.startsWith('.')&&p.endsWith('.blood')&&!p.includes('test')).sort()) {
    read(file).split('\n').forEach((line,i)=>{
      if (/^\s*\/\//.test(line)) return;
      for (const match of line.matchAll(/\bmethod\s*==\s*"([^"]+)"/g)) add(dispatch,match[1],file+':'+(i+1));
    });
  }
  const native=[...new Set([...dispatch.keys(),...sends.keys()])].sort().map(command=>({
    command,send:[...(sends.get(command)??[])],dispatch:[...(dispatch.get(command)??[])],
  }));
  return {...result, warnings, native, optionReads:Object.fromEntries([...options].map(([k,v])=>[k,[...v]]))};
}
if (import.meta.main) {
  const inventory=JSON.parse(readFileSync(0,'utf8'));
  process.stdout.write(JSON.stringify(scan(inventory)));
}
