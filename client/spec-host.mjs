// The test host, see spec-worker.mjs. Its modules take longer to load than the
// browser takes to start, so a worker starts its driver first.
if (process.argv[3] === 'serve' && process.argv[5] === 'chromium') (await import('./early-driver.js')).startEarly();
await import('./spec-worker.mjs');
