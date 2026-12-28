// Exercise the real inline compiler without an upstream checkout or browser.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FixtureRunner } from '../client/fixtures.js';
import { test } from './reference-inline.mjs';

const dir = mkdtempSync(join(tmpdir(), 'blood-inline-types-'));
const fixtures = new FixtureRunner();
try {
  const info = { outputPath: () => dir };
  const { runTSC } = await fixtures.resolveFor(test._pool, ['runTSC'], { info });
  const result = await runTSC({
    'fixtures.ts': `
      import { test, defineConfig, type Config } from '@playwright/test';
      type Options = { port: number };
      const server = test.extend<{ endpoint: (path: string) => string }, Options>({
        port: [8080, { scope: 'worker' }],
        endpoint: async ({ port }, use) => {
          await use(path => 'http://localhost:' + port + path.toLowerCase());
        },
      });
      server.beforeAll(({ port }) => port);
      server('url', async ({ endpoint }) => endpoint('/status'));
      // @ts-expect-error Worker factories cannot depend on test fixtures.
      server.extend({ port: async ({ endpoint }, use) => use(9000) });
      // @ts-expect-error An override cannot change fixture scope.
      server.extend({ port: [9000, { scope: 'test' }] });
      // @ts-expect-error Unknown options cannot be introduced through use.
      server.use({ hostname: 'localhost' });
      const config: Config<Options> = { use: { port: 9000 } };
      defineConfig<Options>(config);
      // @ts-expect-error Custom options must be declared explicitly.
      defineConfig({ use: { port: 9000 } });
    `,
  });
  assert.equal(result.exitCode, 0, result.output);

  const invalid = await runTSC({
    'tsconfig.json': JSON.stringify({
      compilerOptions: { module: 'preserve', moduleResolution: 'bundler', paths: { '#port': ['./port.ts'] } },
      include: ['check.ts'],
    }),
    'port.ts': 'export const port = 9000;',
    'check.ts': `
      import { port } from '#port';
      import { test } from '@playwright/test';
      test.setTimeout(port);
      test.use({ hasTouch: port });
    `,
  });
  assert.notEqual(invalid.exitCode, 0);
  assert.deepEqual(invalid.output.match(/error TS\d+/g), ['error TS2322'], invalid.output);
} finally {
  await fixtures.teardownScope('test');
  await fixtures.teardownScope('worker');
  rmSync(dir, { recursive: true, force: true });
}
