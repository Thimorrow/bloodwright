// Configured projects and the upstream adapter follow Playwright's registration rules.
// Read once: the host removes these variables before it loads user code.
export const projectMode = Boolean(process.env.BLOOD_TEST_PROJECT || process.env.BLOOD_INLINE_PROJECT);
