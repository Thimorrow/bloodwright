import { existsSync } from 'node:fs';
import { resolve, sep } from 'node:path';

// Keep process paths, environment data, and internal scheduler fields out
// of the user-facing JSON file.
export function reportProject(project) {
  const {name, id, metadata, timeout, repeatEach, testDir, outputDir, dependencies, teardown} = project;
  const retries = project.retries.length === 1 && !project.retries[0].condition ?
    project.retries[0].count : project.retries;
  const {workers} = project;
  return {name, id, metadata, timeout, repeatEach, testDir:testDir?.split(sep).join('/'),
    outputDir:outputDir?.split(sep).join('/'), dependencies, teardown, retries, workers};
}

export function reportTargets(params, config, cwd, configDir, env) {
  const github = [], html = [], perfetto = [], terminal = [], json = [], custom = [], junit = [], blob = [], coverage = [], terminalOptions = {};
  const requested = params.reporter ? params.reporter.split(',').map(name => [name]) :
    typeof config.reporter === 'string' ? [[config.reporter]] : config.reporter ?? [];
  const extra = [params['add-reporter'] ?? []].flat().map(name => [name]);
  for (const entry of [...requested,...extra]) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || entry.length > 2)
      throw Error('Invalid inline reporter configuration');
    const [name, options = {}] = entry;
    if (['line','list','dot','failures'].includes(name)) {
      if (Object.keys(options).some(key => !['omitTags','printSteps','printFailuresInline'].includes(key)))
        throw Error('Unsupported terminal reporter options');
      terminalOptions[name] = options;
      terminal.push(name);
    } else if (name === 'github') {
      if (Object.keys(options).some(key => key !== 'omitTags')) throw Error('Unsupported GitHub reporter options');
      github.push(options);
    } else if (name === 'html') {
      if (Object.keys(options).some(key => !['outputFolder','onlyFailures','open','attachmentsBaseURL','title','noSnippets','noCopyPrompt','mergeFiles','doNotInlineAssets'].includes(key)) ||
          (options.open && options.open !== 'never')) throw Error('Unsupported HTML reporter options');
      html.push({path:resolve(configDir, options.outputFolder ?? 'playwright-report'),options});
    } else if (name === 'coverage') {
      if (Object.keys(options).some(key => key !== 'outputDir')) throw Error('Unsupported coverage reporter options');
      coverage.push({outputDir:resolve(configDir, options.outputDir ?? 'coverage')});
    } else if (name === 'perfetto') {
      if (Object.keys(options).some(key => key !== 'outputFile')) throw Error('Unsupported Perfetto options');
      perfetto.push(options.outputFile);
    } else if (name === 'blob') {
      if (Object.keys(options).some(key => !['outputFile','outputDir','fileName'].includes(key)))
        throw Error('Unsupported blob reporter options');
      blob.push(options.outputFile ? resolve(configDir, options.outputFile) :
        resolve(configDir, options.outputDir ?? 'blob-report', options.fileName ?? 'report.zip'));
    } else if (name === 'junit') {
      if (Object.keys(options).some(key => !['outputFile','stripANSIControlSequences','includeProjectInTestName',
        'includeRetries','onlyFailures','fileRoot','addFileAttribute','embedAnnotationsAsProperties'].includes(key)))
        throw Error('Unsupported JUnit reporter options');
      const vars = env.junit;
      const path = vars.OUTPUT_FILE ? resolve(cwd, vars.OUTPUT_FILE) :
        vars.OUTPUT_NAME ? resolve(vars.OUTPUT_DIR ? resolve(cwd, vars.OUTPUT_DIR) : configDir, vars.OUTPUT_NAME) :
        options.outputFile && resolve(configDir, options.outputFile);
      junit.push({path, cwd, configDir, options, env:vars});
    } else if (name === 'json') {
      if (Object.keys(options).some(key => !['outputFile','onlyFailures'].includes(key))) throw Error('Unsupported JSON reporter options');
      const path = env.file ? resolve(cwd, env.file) :
        env.name ? resolve(cwd, env.dir ?? '.', env.name) :
          options.outputFile && resolve(configDir, options.outputFile);
      if (path) json.push({path,options});
    } else if (name.startsWith('.') || name.startsWith('/')) {
      custom.push({path:resolve(configDir, name), options});
    } else if (/^[a-zA-Z0-9_-]+$/.test(name) && existsSync(resolve(configDir, 'node_modules', name, 'index.js'))) {
      custom.push({path:resolve(configDir, 'node_modules', name, 'index.js'), options});
    } else throw Error('Unsupported reporter: ' + name);
  }
  if (json.length && !terminal.length) terminal.push(env.ci ? 'dot' : 'line');
  return {github, terminal, json, custom, junit, blob, coverage, html, perfetto, terminalOptions};
}
