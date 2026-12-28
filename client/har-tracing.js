// context.tracing.startHar() and stopHar(), following Tracing of Playwright
// 1.66.1 (Apache-2.0). Records page traffic only, not API requests.
import { resolve } from 'node:path';
import { recordHar, stopHarRecording } from './har-recorder.js';

export function installHarTracing(context) {
  const {tracing} = context;
  let recorder;

  tracing.startHar = async (path, options = {}) => {
    if (context.isClosed()) throw Error('Target page, context or browser has been closed');
    if (recorder) throw Error('HAR recording has already been started');
    if (typeof path !== 'string' || !path) throw TypeError('Expected a HAR file path');
    const {content, mode, urlFilter, resourcesDir} = options;
    if (resourcesDir !== undefined && typeof resourcesDir !== 'string') throw TypeError('resourcesDir must be a string');
    if (resourcesDir && /\.zip$/i.test(path)) throw Error('resourcesDir option is not compatible with a .zip har file');
    recorder = recordHar(context, {path, content, mode, urlFilter}, undefined,
      resourcesDir ? resolve(resourcesDir) : undefined);
    const stop = () => tracing.stopHar();
    return {dispose:stop, [Symbol.asyncDispose]:stop, [Symbol.dispose]:() => { void stop().catch(() => {}); }};
  };

  tracing.stopHar = async () => {
    const active = recorder;
    if (!active) throw Error('HAR recording has not been started');
    recorder = undefined;
    await stopHarRecording(context, active);
  };
}
