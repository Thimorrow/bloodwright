// Run project preloads before Node applies --frozen-intrinsics. Restore the
// package cwd so Node can still locate the runner's relative entry point.
if (process.env.BLOOD_EARLY_REQUIRES && process.env.BLOOD_TEST_PROJECT) {
  const { cwd } = JSON.parse(require('node:fs').readFileSync(process.env.BLOOD_TEST_PROJECT, 'utf8'));
  const load = require('node:module').createRequire(require('node:path').join(cwd, 'preload.js'));
  const names = JSON.parse(process.env.BLOOD_EARLY_REQUIRES);
  // Children spawned by a preload must inherit the original --require and --import.
  process.env.NODE_OPTIONS = process.env.BLOOD_NODE_OPTIONS;
  delete process.env.BLOOD_EARLY_REQUIRES;
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    for (const name of names) load(name);
  } finally { process.chdir(previous); }
}
