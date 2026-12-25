# Engineering decisions

These entries describe the current implementation. They can change as new evidence arrives.

## DEC-001 · Native driver, TypeScript bindings

Blood owns the process and protocol state. Node is the host for existing TS test functions. Compatible test files keep their imports through a resolver local to that process. This avoids rewriting user code or modifying an installed Playwright package. Unsupported options must be documented and tested before parity is claimed.

## DEC-002 · Isolation by browser context

Separate sites and tests can share a browser process if their contexts are distinct. No real user profile is used. A test must demonstrate storage isolation and invalidation on close. A crashed worker must never silently pass a test.

## DEC-003 · Reproducible performance claims

Compare Blood with upstream Playwright and, where possible, a direct implementation with equivalent protocol traffic. Report cold and warm latency separately. Virtual clocks and overlapping independent operations answer different questions from sequential user-visible latency. Report them separately.
