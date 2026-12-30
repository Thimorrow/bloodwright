import { existsSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters as strip } from 'node:util';
import { diagnosticText } from './report-filter.mjs';
import { cases } from './project-blob.mjs';

export function streamText(chunks) {
  return Buffer.concat(chunks.map(chunk => chunk.buffer !== undefined ?
    Buffer.from(chunk.buffer, 'base64') : Buffer.from(chunk.text))).toString();
}

function clean(text) {
  return String(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
}

function xml(tag, attrs, body) {
  const values = Object.entries(attrs).filter(([,v]) => v !== undefined).map(([k,v]) =>
    ' ' + k + '="' + clean(v).replaceAll('&', '&amp;').replaceAll('"','&quot;')
      .replaceAll('<','&lt;').replaceAll('>','&gt;') + '"').join('');
  return '<' + tag + values + (body === undefined ? '/>' : '>\n' + body + '\n</' + tag + '>');
}

const data = text => '<![CDATA[' + clean(text).replaceAll(']]>', ']]&gt;') + ']]>';
const counts = () => ({tests:0, failures:0, errors:0, skipped:0});
function problem(result) {
  const message = strip(result.errors[0]?.message ?? result.error?.message ?? 'Expected to fail, but passed.');
  const matcher = message.split('\n')[0].match(/expect\([^)]*\)\.(?:not\.)?(\w+)/);
  const type = matcher ? 'expect.' + matcher[1] : message.match(/^([\w.]+Error|Error):/)?.[1] ?? 'Error';
  const failure = !!matcher || type === 'AssertionError' || result.status === 'passed';
  return {result, tag:failure ? 'failure' : 'error', attrs:{message:message.split('\n')[0].replace(/^\w+?: /,''), type},
    detail:result.errors.map(e => diagnosticText(e)).join('\n') || message};
}

export function junit(report, target, local) {
  const {options, path, cwd, configDir, env} = target;
  const flag = (key, name) => env[key] !== undefined ? !['0','false'].includes(env[key]) : !!options[name];
  const includeProject = flag('INCLUDE_PROJECT_IN_TEST_NAME','includeProjectInTestName');
  const includeRetries = target.onlyFailures || flag('INCLUDE_RETRIES','includeRetries');
  const addFile = flag('ADD_FILE_ATTRIBUTE','addFileAttribute');
  const fileRoot = env.FILE_ROOT ? resolve(cwd, env.FILE_ROOT) : resolve(configDir, options.fileRoot ?? '.');
  const text = flag('STRIP_ANSI','stripANSIControlSequences') ? strip : value => value;
  const total = counts(), suites = [];
  for (const project of report.config.projects) {
    const rows = [...cases(report)].filter(c => c.test.projectId === project.id);
    for (const [file, tests] of Map.groupBy(rows, item => item.spec.file)) {
      const suite = counts(), children = [];
      let duration = 0;
      for (const {test, parents, spec} of tests) {
        const elements = [];
        ++suite.tests;
        const name = (includeProject && project.name ? '[' + project.name + '] ' : '') + [...parents, spec.title].join(' › ');
        const time = test.results.reduce((n,r) => n + r.duration, 0) / 1000;
        duration += time;
        if (test.annotations?.length)
          elements.push(xml('properties', {}, test.annotations.map(a => xml('property', {name:a.type, value:a.description ?? ''})).join('\n')));
        if (test.status === 'skipped') {
          ++suite.skipped;
          elements.push(xml('skipped', {}));
        }
        const problems = test.results.filter(r => (r.unexpected || r.status !== test.expectedStatus) && r.status !== 'skipped').map(problem);
        if (test.status === 'unexpected') {
          const first = problems[0];
          if (!first) throw Error('Missing JUnit failure details');
          ++suite[first.tag + 's'];
          const detail = includeRetries ? first.detail : problems.map((p, i) =>
            (i ? 'Retry #' + i + '\n' : '') + p.detail).join('\n');
          elements.push(xml(first.tag, first.attrs, data(text(detail))));
        }
        if (includeRetries) {
          const flaky = test.status === 'flaky';
          for (const p of problems.slice(flaky ? 0 : 1)) {
            const retry = [xml('stackTrace', {}, data(text(p.detail)))];
            for (const type of ['out','err']) {
              const content = streamText(p.result['std' + type]);
              if (content) retry.push(xml('system-' + type, {}, data(text(content))));
            }
            elements.push(xml((flaky ? 'flaky' : 'rerun') + (p.tag === 'failure' ? 'Failure' : 'Error'),
              p.attrs, retry.join('\n')));
          }
        }
        let out = '', err = '';
        const separate = includeRetries ? new Set(problems.slice(test.status === 'flaky' ? 0 : 1).map(p => p.result)) : new Set();
        for (const result of test.results) {
          if (separate.has(result)) continue;
          out += streamText(result.stdout);
          err += streamText(result.stderr);
          for (const attachment of result.attachments) {
            if (!attachment.path || !existsSync(local(attachment.path))) continue;
            out += '\n[[ATTACHMENT|' + relative(path ? dirname(path) : cwd, attachment.path) + ']]\n';
          }
        }
        if (out) elements.push(xml('system-out', {}, data(text(out))));
        if (err) elements.push(xml('system-err', {}, data(text(err))));
        const source = addFile ? relative(fileRoot, resolve(project.testDir, file)).split(sep).join('/') : undefined;
        children.push(xml('testcase', {name, classname:file, time, file:source}, elements.join('\n')));
      }
      for (const key of Object.keys(total)) total[key] += suite[key];
      suites.push(xml('testsuite', {name:file, hostname:project.name, timestamp:report.stats.startTime,
        ...suite, time:duration}, children.join('\n')));
    }
  }
  // Playwright leaves these out, so a run with a broken setup looks successful.
  if (report.errors?.length) {
    const suite = counts(), children = [];
    for (const error of report.errors) {
      const p = problem({errors:[{...error, message:error.message ?? String(error.value)}]});
      ++suite.tests;
      ++suite[p.tag + 's'];
      children.push(xml('testcase', {name:p.attrs.message, classname:'Run errors', time:0}, xml(p.tag, p.attrs, data(text(p.detail)))));
    }
    for (const key of Object.keys(total)) total[key] += suite[key];
    suites.push(xml('testsuite', {name:'Run errors', timestamp:report.stats.startTime, ...suite, time:0}, children.join('\n')));
  }
  return xml('testsuites', {id:env.SUITE_ID ?? '', name:env.SUITE_NAME ?? '', ...total,
    time:report.stats.duration / 1000}, suites.join('\n')) + '\n';
}
