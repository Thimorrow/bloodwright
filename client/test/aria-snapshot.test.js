import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as engines from '../index.js'
import { expect } from '../expect.js'

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' native ARIA snapshots and references', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch()
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.setContent('<button>One</button><button>Two</button>')
    assert.deepEqual(await page.locator('button').first().ariaSnapshotJSON(), [{role:'button', name:'One'}])
    assert.equal(await page.ariaSnapshot({mode:'ai'}), [
      '- generic [active] [ref=e1]:',
      '  - button "One" [ref=e2]',
      '  - button "Two" [ref=e3]',
    ].join('\n'))
    await page.getByRef('e2').evaluate(el => el.textContent = 'New')
    const [root] = await page.ariaSnapshotJSON({mode:'ai'})
    assert.deepEqual(root.children.map(node => node.ref), ['e4', 'e3'])
    assert.equal(await page.getByRef('e3').textContent(), 'Two')
    await assert.rejects(page.getByRef('e2').normalize(), /No element matching aria-ref=e2/)
    assert.throws(() => page.getByRef('e2 >> css=body'), /Invalid ARIA/)
    await page.setContent('<p>Line 1<br>Line 2</p><input required aria-label="Name">')
    await expect(page.locator('body')).toMatchAriaSnapshot(`
      - paragraph: |
          Line 1
          Line 2
      - textbox "  Na\u00adme\u200b " [required]
    `, {timeout: 500})
  })

  test(name + ' ARIA frame snapshots share depth and preserve document-local refs', {
    skip: !process.env[name.toUpperCase()], timeout: 25000,
  }, async t => {
    const browser = await engines[name].launch()
    t.after(() => browser.close())
    const page = await browser.newPage()
    await page.setContent('<nav><iframe srcdoc="<ul><li><button>Deep</button></li></ul>"></iframe></nav>')
    assert.equal(await page.ariaSnapshot({mode:'ai', depth:3}), [
      '- navigation [ref=e2]:',
      '  - iframe [ref=e3]:',
      '    - /baseURI: about:blank',
      '    - list [ref=f1e2]:',
      '      - listitem [ref=f1e3]',
    ].join('\n'))
    const [list] = await page.frameLocator('iframe').locator('ul').ariaSnapshotJSON({mode:'ai'})
    assert.equal(list.ref, 'f1e2')
    assert.equal(await page.getByRef('f1e4').textContent(), 'Deep')
    const normalized = await page.getByRef('f1e4').describe('nested').normalize()
    assert.equal(await normalized.textContent(), 'Deep')
    assert.equal(await page.ariaSnapshot(), '- navigation:\n  - iframe')
    await page.setContent('<iframe src="data:text/html,<h1>Opaque</h1>"></iframe><button>Parent</button>')
    assert.equal(await page.frameLocator('iframe').locator('body').ariaSnapshot(), '- heading "Opaque" [level=1]')
    assert.equal(await page.locator('button').ariaSnapshot(), '- button "Parent"')
  })
}
