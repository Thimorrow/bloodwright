import type { TestInfo } from './test.js';

export interface FixtureOptions {
  scope?: 'test' | 'worker';
  option?: boolean;
  auto?: boolean | 'all-hooks-included';
  box?: boolean;
  title?: string;
  timeout?: number;
}

export type TestFixture<R, Args> = (
  args: Args,
  use: (value: R) => Promise<void>,
  testInfo: TestInfo,
) => Promise<void> | void;

export type WorkerFixture<R, Args> = (
  args: Args,
  use: (value: R) => Promise<void>,
  workerInfo?: unknown,
) => Promise<void> | void;

export type TestFixtureValue<R, Args> =
  | R
  | TestFixture<R, Args>
  | [R, FixtureOptions]
  | [TestFixture<R, Args>, FixtureOptions];

export type WorkerFixtureValue<R, Args> =
  | R
  | WorkerFixture<R, Args>
  | [R, FixtureOptions & { scope?: 'worker' }]
  | [WorkerFixture<R, Args>, FixtureOptions & { scope: 'worker' }];

export type Fixtures<
  T extends Record<string, any> = {},
  W extends Record<string, any> = {},
  PT extends Record<string, any> = {},
  PW extends Record<string, any> = {},
> = {
  [K in keyof T]?: TestFixtureValue<T[K], T & W & PT & PW>;
} & {
  [K in keyof W]?: WorkerFixtureValue<W[K], W & PW>;
} & {
  [K in keyof PT]?: TestFixtureValue<PT[K], PT & PW>;
} & {
  [K in keyof PW]?: WorkerFixtureValue<PW[K], PW>;
};
