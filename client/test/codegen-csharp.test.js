import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findLanguage, generateSource } from '../recorder/codegen.js';

function source(target, options = {}) {
  const entries = [{name:'openPage'}, {name:'navigate', url:'https://example.test/'}]
    .map(action => ({alias:'page', action, signals:{}}));
  return generateSource(findLanguage(target), entries, {
    browserName:'chromium', launchOptions:{headless:false}, contextOptions:{}, ...options,
  }).text;
}

test('C# library preserves a standalone device preset', () => {
  assert.equal(source('csharp', {deviceName:'Pixel 2'}), `using Microsoft.Playwright;
using System;
using System.Threading.Tasks;

using var playwright = await Playwright.CreateAsync();
await using var browser = await playwright.Chromium.LaunchAsync(new()
{
    Headless = false,
});
var context = await browser.NewContextAsync(playwright.Devices["Pixel 2"]);
var page = await context.NewPageAsync();
await page.GotoAsync("https://example.test/");`);
});

test('C# library expands device defaults with explicit context overrides', () => {
  const text = source('csharp', {
    browserName:'webkit', deviceName:'iPhone 11',
    launchOptions:{channel:'test', headless:false, proxy:{server:'http://localhost:8080'}},
    contextOptions:{
      colorScheme:'dark', geolocation:{latitude:37.819722, longitude:-122.478611},
      locale:'es', permissions:['geolocation'], timezoneId:'Europe/Rome',
      userAgent:'hardkodemium', viewport:{width:1280, height:720},
    },
  });
  assert.equal(text.slice(text.indexOf('await using'), text.indexOf('var page')), `await using var browser = await playwright.Webkit.LaunchAsync(new()
{
    Channel = "test",
    Headless = false,
    Proxy = new()
    {
        Server = "http://localhost:8080",
    },
});
var context = await browser.NewContextAsync(new()
{
    ColorScheme = ColorScheme.Dark,
    Geolocation = new()
    {
        Latitude = 37.819722m,
        Longitude = -122.478611m,
    },${process.platform === 'linux' ? '' : `
    HasTouch = true,
    IsMobile = true,`}
    Locale = "es",
    Permissions = new[] { "geolocation" },
    Screen = new()
    {
        Height = 896,
        Width = 414,
    },
    TimezoneId = "Europe/Rome",
    UserAgent = "hardkodemium",
    ViewportSize = new()
    {
        Height = 720,
        Width = 1280,
    },
});
`);
});

for (const [framework, namespace, attributes, method] of [
  ['mstest', 'MSTest', '[TestClass]\n', 'TestMethod'],
  ['nunit', 'NUnit', '[Parallelizable(ParallelScope.Self)]\n[TestFixture]\n', 'Test'],
  ['xunit', 'Xunit', '', 'Fact'],
]) {
  const target = 'csharp-' + framework;
  test(target + ' only overrides ContextOptions when needed', () => {
    assert(!source(target).includes('ContextOptions()'));
    assert.equal(source(target, {contextOptions:{colorScheme:'dark'}}), `using Microsoft.Playwright.${namespace};
using Microsoft.Playwright;
${framework === 'xunit' ? 'using Xunit;\n' : ''}
${attributes}public class Tests : PageTest
{
    public override BrowserNewContextOptions ContextOptions()
    {
        return new()
        {
            ColorScheme = ColorScheme.Dark,
        };
    }

    [${method}]
    public async Task MyTest()
    {
        await Page.GotoAsync("https://example.test/");
    }
}
`);
  });

  test(target + ' uses PageTest device presets and expands overrides', () => {
    const deviceName = 'Pixel 2';
    assert(source(target, {deviceName}).includes('return Playwright.Devices["Pixel 2"];'));
    const text = source(target, {deviceName, contextOptions:{locale:'es'}});
    assert(text.includes('HasTouch = true,'));
    assert(text.includes('Locale = "es",'));
    assert(text.includes('ViewportSize = new()'));
    assert(!/DefaultBrowserType|DeviceScaleFactor/.test(text));
  });
}

test('C# library prints empty context and escaped storage paths', () => {
  assert(source('csharp').includes('var context = await browser.NewContextAsync();'));
  const text = source('csharp', {contextOptions:{storageState:'C:\\load.json'}, saveStorage:'C:\\save.json'});
  assert(text.includes(String.raw`var context = await browser.NewContextAsync(new()
{
    StorageStatePath = "C:\\load.json",
});`));
  assert(text.endsWith(String.raw`await context.StorageStateAsync(new()
{
    Path = "C:\\save.json"
});
`));
});
