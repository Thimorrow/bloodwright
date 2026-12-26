# Bloodwright

An experimental browser driver and TypeScript test runner written in Blood. Runs trusted Playwright-style tests on Chromium, Firefox and WebKit. Compatibility with Playwright 1.66.1 is partial. This project is independent of Microsoft.

## Install

Use Node 25.9.0 or later on macOS or glibc Linux (arm64 or x64). On Windows, use Linux Node and npm inside WSL2. Native Windows and Alpine Linux are unsupported.

```sh
npm install -D bloodwright
npx bloodwright install chromium
npx bloodwright test tests
```

Replace `tests` with a spec file or directory. Omit `chromium` to install all three browsers. Linux needs the system libraries required by Playwright browsers. No Blood compiler is required.

## Try a test

Save as `tests/example.spec.ts`. The runner resolves the test import inside its own process.

```ts
import { test, expect } from '@playwright/test';

test('greeting', async ({ page }) => {
  await page.setContent('<h1>Hello</h1>');
  await expect(page.getByRole('heading')).toHaveText('Hello');
});
```

Use `npx bloodwright test --help` for runner options or `npx bloodwright mcp chromium` for the stdio agent interface. Only use trusted tests, configs and applications. Discovery executes top-level code.

Apache-2.0. See LICENSE and NOTICE.
