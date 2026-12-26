import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diagnosticText } from './report-filter.mjs';

const escape = text => String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
  .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');

function cases(suite, prefix = []) {
  const tests = suite.specs.flatMap(spec => spec.tests.map(test => ({...test, file:spec.file,
    title:[...prefix, spec.title].join(' › '), line:spec.line})));
  return tests.concat((suite.suites ?? []).flatMap(child => cases(child, [...prefix, child.title])));
}
const duration = test => test.results.reduce((n, r) => n + r.duration, 0);
const message = error => error ? diagnosticText(error) : '';

export function junitReport(report, options = {}) {
  const groups = report.suites.map(s => ({name:s.file, tests:cases(s)}));
  if (report.errors.length) groups.push({name:'Run errors',tests:report.errors.map(error =>
    ({title:error.message, status:'unexpected', results:[{error, duration:0, stdout:[],stderr:[],attachments:[]}]}))});
  const attrs = tests => 'tests="' + tests.length + '" failures="' + tests.filter(t => t.status === 'unexpected').length +
    '" skipped="' + tests.filter(t => t.status === 'skipped').length + '" errors="0"';
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites ' + attrs(groups.flatMap(g => g.tests)) + ' time="' + report.stats.duration/1000 + '">'];
  for (const {name, tests} of groups) {
    lines.push('<testsuite name="' + escape(name) + '" ' + attrs(tests) + ' time="' + tests.reduce((n,t) => n+duration(t),0)/1000 + '">');
    for (const test of tests) {
      const prefix = options.includeProjectInTestName && test.projectName ? '[' + test.projectName + '] ' : '';
      lines.push('<testcase name="' + escape(prefix+test.title) + '" classname="' + escape(name) + '" time="' + duration(test)/1000 + '">');
      if (test.status === 'skipped') lines.push('<skipped/>');
      if (test.status === 'unexpected') {
        const error = test.results.at(-1)?.error;
        lines.push('<failure message="' + escape(error?.message ?? test.title) + '">' + escape(message(error)) + '</failure>');
      }
      for (const type of ['out','err']) {
        const text = test.results.flatMap(r => r['std' + type].map(v => v.text));
        if (type === 'out') for (const r of test.results)
          for (const a of r.attachments) if (a.path) text.push('\n[[ATTACHMENT|' + a.path + ']]\n');
        if (text.length) lines.push('<system-' + type + '>' + escape(text.join('')) + '</system-' + type + '>');
      }
      lines.push('</testcase>');
    }
    lines.push('</testsuite>');
  }
  return [...lines,'</testsuites>',''].join('\n');
}

const labels = {unexpected:'Failed', flaky:'Flaky', skipped:'Skipped', expected:'Passed'};
function attachment(item) {
  // No file: links, external fetches, or active markup from test attachments.
  let data = item.body;
  if (item.path) {
    try { data = readFileSync(item.path).toString('base64'); }
    catch { return '<span>' + escape(item.name) + ' (unavailable)</span>'; }
  }
  if (!data) return escape(item.name);
  const type = item.contentType === 'image/png' ? 'image/png' : 'application/octet-stream';
  const suffix = {'image/png':'.png', 'application/zip':'.zip', 'video/webm':'.webm'}[item.contentType] ?? '.bin';
  return '<a download="' + escape(item.name) + suffix + '" href="data:' + type + ';base64,' +
    escape(data) + '">' + escape(item.name) + ' ↓</a>';
}
function stepList(steps) {
  return steps?.length ? '<ol>' + steps.map(step => '<li>' + escape(step.title) + ' <small>' +
    step.duration + ' ms</small>' + stepList(step.steps) + '</li>').join('') + '</ol>' : '';
}
function detail(test) {
  const attempts = test.results.map(result => {
    const log = [...result.stdout,...result.stderr].map(item => item.text).join('');
    return '<section><strong>Attempt ' + (result.retry + 1) + ' · ' + escape(result.status) + '</strong> ' +
      '<small>' + result.duration + ' ms</small>' + stepList(result.steps) +
      result.errors.map(error => '<pre>' + escape(message(error)) + '</pre>').join('') +
      (log ? '<details><summary>Output</summary><pre>' + escape(log) + '</pre></details>' : '') +
      '<nav>' + result.attachments.map(attachment).join('') + '</nav></section>';
  }).join('');
  return '<details class="test" data-state="' + test.status + '"><summary><b>' + labels[test.status] +
    '</b><span>' + escape(test.title) + '<small>' + escape([test.projectName, test.file + ':' + test.line].filter(Boolean).join(' · ')) +
    '</small></span><time>' + duration(test) + ' ms</time></summary>' + (attempts || '<section>No attempts</section>') + '</details>';
}

export function htmlReport(report, folder, archive) {
  const tests = report.suites.flatMap(s => cases(s));
  const stats = report.stats;
  const tabs = Object.entries({all:'All',...labels}).map(([state,label]) =>
    '<button data-filter="' + state + '" aria-pressed="' + (state === 'all') + '">' + label + ' ' +
    (state === 'all' ? tests.length : stats[state]) + '</button>').join('');
  mkdirSync(folder, {recursive:true});
  writeFileSync(join(folder,'index.html'), `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
<title>Bloodwright · Test report</title>
<style>
*{box-sizing:border-box}body{max-width:1000px;margin:6vh auto;background:#fafafa;color:#20232b;font:14px/1.5 system-ui;padding:0 20px}
header,nav,summary{display:flex;align-items:center;gap:14px}header{justify-content:space-between}h1{font-size:25px;letter-spacing:-.7px;margin:0}
small,time{color:#626875;font-size:12px;font-variant-numeric:tabular-nums}small{display:block;margin-top:3px}
nav{flex-wrap:wrap;gap:4px;margin:20px 0}button,input{color:inherit;font:inherit;border:1px solid transparent;background:none;border-radius:7px;padding:7px 12px}
input{margin-left:auto;background:white;border-color:#d6d8dd;width:230px}button:hover,summary:hover{background:#f1f3f6}
button[aria-pressed=true]{background:#222934;color:white}button,summary{cursor:pointer}
main{border:1px solid #dfe1e6;border-radius:10px;overflow:hidden;background:white}
.test{border-bottom:1px solid #eaebee}.test:last-of-type{border:0}summary{padding:14px 16px;list-style:none}summary::-webkit-details-marker{display:none}
summary:before{content:'›';font-size:20px;color:#717784}details[open]>summary:before{transform:rotate(90deg)}
span{flex:1;font-weight:550;min-width:0;overflow-wrap:anywhere}b{color:#17734d;width:60px;font-size:12px}
[data-state=unexpected] b{color:#b72828}[data-state=flaky] b{color:#995503}[data-state=skipped] b{color:#696e7b}
section{padding:16px 22px;background:#f7f8fa;border-top:1px solid #eaebee}section nav{margin:8px 0 0;gap:16px}
a{color:#205ab2}pre{padding:14px;background:#222934;color:white;font:12px/1.6 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;border-radius:6px}
p{text-align:center;padding:20px;color:#626875}li small,section>small{display:inline}
@media(max-width:700px){body{margin:24px auto;padding:0 12px}input{width:100%;margin-top:5px}button{padding:6px 7px;font-size:12px}summary{padding:12px;gap:7px}b{width:49px}time{font-size:11px}}
</style>
<header><h1>Test report</h1><time>${escape(stats.startTime.slice(0,16).replace('T',' '))} UTC · ${(stats.duration/1000).toFixed(1)} s</time></header>
<nav>${tabs}<input type="search" aria-label="Filter tests" placeholder="Filter tests or files"></nav>
${report.errors.map(e => '<pre>' + escape(message(e)) + '</pre>').join('')}
<main>${tests.map(detail).join('')}<p hidden>No matching tests</p></main>
<script>
const input=document.querySelector('input'), buttons=document.querySelectorAll('button');
let state='all';
function filter(){
  let count=0;
  for(const test of document.querySelectorAll('.test')){
    test.hidden=(state!=='all' && test.dataset.state!==state) ||
      !test.firstElementChild.textContent.toLowerCase().includes(input.value.toLowerCase());
    if(!test.hidden) count++;
  }
  document.querySelector('p').hidden=!!count;
}
for(const button of buttons) button.onclick=()=>{
  state=button.dataset.filter;
  for(const other of buttons) other.setAttribute('aria-pressed',String(other===button));
  filter();
};
input.oninput=filter;filter();
</script>${archive ? '<template id="playwrightReportBase64">data:application/zip;base64,' + archive + '</template>' : ''}</html>`);
}
