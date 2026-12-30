// Points where a test runner takes part in library calls. An ordinary import
// of the library leaves them all unset.
export const hooks = {
  // Launch options of the current project, and the context options of the current test.
  launchDefaults: undefined,
  contextDefaults: undefined,
  // Every browser started while a test runs, with whatever started it.
  browserLaunched: undefined,
  // APIRequestContext: its default options, a new one, and one about to be disposed.
  requestDefaults: undefined,
  requestCreated: undefined,
  requestDisposing: undefined,
  // Groups one public call of the library under a title.
  step: undefined,
  // Identifies the test step to which the driver commands of a call belong.
  currentCall: undefined,
  // How many more tests this worker can expect after the current one.
  testsAhead: undefined,
  // The user takes over. A test timeout must not end the session.
  willPause: undefined,
};
