// The native client permits custom drivers with no local browser. For the
// packaged driver, reject missing installations before starting the process.
import { accessSync, constants } from 'node:fs';
import { configure, validateHost } from './browsers.mjs';
import * as library from './client/index.js';

configure();
for (const type of [library.chromium, library.firefox, library.webkit]) {
  // The installed CLI can add the encoder after a context has been created.
  // Check availability when the first recording page actually opens.
  const path = process.env.BLOOD_FFMPEG;
  type._videoEncoder = {path, validate(operation) {
    try { accessSync(path, constants.X_OK); }
    catch (cause) {
      throw Error(operation + ": Executable doesn't exist at " + path + '\nRun npx playwright install ffmpeg', {cause});
    }
  }};
  const persistent = type.launchPersistentContext;
  type.launchPersistentContext = async (dir, options) => {
    if (options?.recordVideo) type._videoEncoder.validate('browserType.launchPersistentContext');
    return persistent(dir, options);
  };
  const launch = type.launch;
  type.launch = async (options = {}) => {
    if (!options.driverPath) accessSync(options.executablePath ?? type.executablePath(), constants.X_OK);
    if (options.driverPath || options.executablePath) return launch(options);
    let browser;
    await validateHost(type.name(), async () => { browser = await launch(options); }).catch(async error => {
      await browser?.close();
      throw error;
    });
    return browser ?? launch(options);
  };
}
export * from './client/index.js';
export default library;
