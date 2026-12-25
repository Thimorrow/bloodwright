import type { Browser, BrowserContext, Page } from './index.js';
export { chromium, firefox, webkit } from './index.js';

type Fixtures = { browser: Browser; context: BrowserContext; page: Page; browserName: 'chromium' | 'firefox' | 'webkit' };
type TestInfo = { title: string; retry: number; annotations: Array<{type: string; description?: string}> };
type Callback = (fixtures: Fixtures, info: TestInfo) => Promise<void> | void;
export const test: {
  (title: string, callback: Callback): void;
  info(): TestInfo;
  describe(title: string, define: () => void): void;
  beforeEach(callback: Callback): void;
  afterEach(callback: Callback): void;
};
export function expect(actual: unknown): {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toContain(expected: unknown): void;
  toHaveText(expected: string): Promise<void>;
  toHaveValue(expected: string): Promise<void>;
  toHaveCount(expected: number): Promise<void>;
  toHaveTitle(expected: string): Promise<void>;
  toHaveURL(expected: string): Promise<void>;
  toBeVisible(): Promise<void>;
  toBeHidden(): Promise<void>;
  toBeEnabled(): Promise<void>;
  toBeDisabled(): Promise<void>;
  toBeChecked(): Promise<void>;
};
