import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Keep process paths, environment data, and internal scheduler fields out
// of the user-facing JSON file.
export function reportProject(project) {
  const {name, id, metadata, timeout, repeatEach, testDir, outputDir, dependencies, teardown} = project;
  const retries = project.retries.length === 1 && !project.retries[0].condition ?
    project.retries[0].count : project.retries;
  return {name, id, metadata, timeout, repeatEach, testDir, outputDir, dependencies, teardown, retries};
}

export function reportTargets(params, config, cwd, configDir, env) {
  const terminal = [], json = [], custom = [], junit = [], blob = [], terminalOptions = {};
  const requested = params.reporter ? params.reporter.split(',').map(name => [name]) :
    typeof config.reporter === 'string' ? [[config.reporter]] : config.reporter ?? [];
  for (const entry of requested) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || entry.length > 2)
      throw Error('Invalid inline reporter configuration');
    const [name, options = {}] = entry;
    if (['line','list','dot'].includes(name)) {
      if (Object.keys(options).some(key => !['omitTags','printSteps','printFailuresInline'].includes(key)))
        throw Error('Unsupported terminal reporter options');
      terminalOptions[name] = options;
      terminal.push(name);
    } else if (name === 'blob') {
      if (Object.keys(options).some(key => !['outputFile','outputDir','fileName'].includes(key)))
        throw Error('Unsupported blob reporter options');
      blob.push(options.outputFile ? resolve(configDir, options.outputFile) :
        resolve(configDir, options.outputDir ?? 'blob-report', options.fileName ?? 'report.zip'));
    } else if (name === 'junit') {
      if (Object.keys(options).some(key => !['outputFile','stripANSIControlSequences','includeProjectInTestName',
        'includeRetries','fileRoot','addFileAttribute','embedAnnotationsAsProperties'].includes(key)))
        throw Error('Unsupported JUnit reporter options');
      const vars = env.junit;
      const path = vars.OUTPUT_FILE ? resolve(cwd, vars.OUTPUT_FILE) :
        vars.OUTPUT_NAME ? resolve(vars.OUTPUT_DIR ? resolve(cwd, vars.OUTPUT_DIR) : configDir, vars.OUTPUT_NAME) :
        options.outputFile && resolve(configDir, options.outputFile);
      junit.push({path, cwd, configDir, options, env:vars});
    } else if (name === 'json') {
      if (Object.keys(options).some(key => key !== 'outputFile')) throw Error('Unsupported JSON reporter options');
      const path = env.file ? resolve(cwd, env.file) :
        env.name ? resolve(cwd, env.dir ?? '.', env.name) :
          options.outputFile && resolve(configDir, options.outputFile);
      if (path) json.push(path);
    } else if (name.startsWith('.') || name.startsWith('/')) {
      custom.push({path:resolve(configDir, name), options});
    } else if (/^[a-zA-Z0-9_-]+$/.test(name) && existsSync(resolve(configDir, 'node_modules', name, 'index.js'))) {
      custom.push({path:resolve(configDir, 'node_modules', name, 'index.js'), options});
    } else throw Error('Unsupported reporter: ' + name);
  }
  if (json.length && !terminal.length) terminal.push(env.ci ? 'dot' : 'line');
  return {terminal, json, custom, junit, blob, terminalOptions};
}
