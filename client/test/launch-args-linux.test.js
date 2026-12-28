import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { chromium } from '../index.js';
import { checkLaunchArgs } from '../attachment.js';

const validArgs = [
  // Explicit container/CI sandbox opt-in (never enabled by default).
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--no-zygote',
  // Shared memory, GPU, and headless Linux switches.
  '--disable-dev-shm-usage',
  '--disable-gpu',
  '--disable-gpu-compositing',
  '--disable-software-rasterizer',
  '--enable-unsafe-swiftshader',
  '--headless=new',
  '--headless=old',
  '--use-gl=angle',
  '--use-gl=egl',
  '--use-gl=swiftshader',
  '--use-gl=swiftshader-webgl',
  '--use-gl=desktop',
  '--use-gl=disabled',
  '--use-gl=osmesa',
  '--use-gl=vulkan',
  '--use-angle=swiftshader',
  '--use-angle=swiftshader-webgl',
  '--use-angle=gl',
  '--use-angle=gles',
  '--use-angle=vulkan',
  '--use-angle=d3d11',
  '--use-angle=metal',
  '--use-angle=default',
  // Standard Playwright/CI switches.
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-default-apps',
  '--disable-sync',
  '--disable-translate',
  '--metrics-recording-only',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  '--single-process',
  '--window-size=1,1',
  '--window-size=1280,720',
  '--window-size=16384,16384',
  '--lang=en-US',
  '--lang=it',
  '--lang=zh_CN',
  '--lang=en-US-x-twain',
  '--force-color-profile=srgb',
  '--force-color-profile=scrgb-linear',
  '--force-color-profile=display-p3-d65',
  '--force-color-profile=generic-rgb',
  '--force-color-profile=color-spin-gamma24',
  '--force-color-profile=rec2020',
];

const invalidArgs = [
  '--use-gl=',
  '--use-gl=foo;bar',
  '--use-gl=angle --no-sandbox',
  '--use-angle=',
  '--use-angle=unknown',
  '--headless=',
  '--headless=foo',
  '--window-size=',
  '--window-size=0,0',
  '--window-size=0,720',
  '--window-size=1280,0',
  '--window-size=01280,720',
  '--window-size=16385,720',
  '--window-size=1280',
  '--window-size=1280,720,1',
  '--window-size=1280x720',
  '--window-size=-1,720',
  '--window-size=1280,720 --foo',
  '--lang=',
  '--lang=en US',
  '--lang=en;rm',
  '--lang=en/US',
  '--lang=' + 'a'.repeat(36),
  '--force-color-profile=',
  '--force-color-profile=hdr',
  '--disable-gpu-sandbox',
  '--remote-debugging-address=0.0.0.0',
  '--remote-debugging-pipe',
  '--remote-debugging-pipe=1',
  '--user-data-dir=/tmp/other',
  '--user-agent=bad\r\nheader',
  '--no-sandbox --foo',
  '--disable-setuid-sandbox=1',
  '--unknown-switch',
  'https://example.test/',
  'about:blank',
];

test('checkLaunchArgs accepts standard Linux/container Chromium switches', () => {
  for (const arg of validArgs) {
    assert.deepEqual(checkLaunchArgs('chromium', [arg]), [arg], arg);
  }
  assert.deepEqual(checkLaunchArgs('chromium', validArgs), validArgs);
});

test('checkLaunchArgs rejects invalid and dangerous Chromium switches', () => {
  for (const arg of invalidArgs) {
    assert.throws(() => checkLaunchArgs('chromium', [arg]), Error, arg);
  }
});

test('default Chromium launch command keeps the sandbox enabled', () => {
  const source = readFileSync(new URL('../../browser.blood', import.meta.url), 'utf8');
  const start = source.indexOf('executable.clone(), "--remote-debugging-pipe"');
  assert.ok(start >= 0);
  const block = source.slice(start, source.indexOf(']', start));
  assert.ok(!block.includes('--no-sandbox'));
  assert.ok(!block.includes('--disable-setuid-sandbox'));
  assert.ok(!block.includes('--no-zygote'));
});

test('Chromium launches directly with explicit Linux container args', {
  skip: !process.env.CHROMIUM, timeout: 30000,
}, async () => {
  const browser = await chromium.launch({
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-gl=angle'],
  });
  try {
    const page = await browser.newPage();
    await page.goto('data:text/html,<title>Linux Args OK</title><h1>Container Ready</h1>');
    assert.equal(await page.title(), 'Linux Args OK');
    assert.equal(await page.textContent('h1'), 'Container Ready');
  } finally {
    await browser.close();
  }
});
