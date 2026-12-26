// Conformance-only fixture. Upstream specs reach for two internals of the
// `playwright` object. The hook applies options from a Playwright Test config,
// and a conformance run has no such config.
import * as engines from '../client/index.js';

export const playwright = {
  ...engines,
  _instrumentation: {async runBeforeCreateRequestContext() {}},
};
