// Electron's default app has parsed the switches. Hide our switches and
// the --require pair from the application's process.argv.
process.argv.splice(1, process.argv.indexOf(__filename));
