import { mkdtemp, copyFile, writeFile, rm } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const dir = await mkdtemp(resolve('bench', 'upstream-'))
try {
  // The upstream runner sees byte-identical input with its original imports.
  for (const file of ['guest.spec.ts','fixture.html','import.spec.ts'])
    await copyFile(resolve('examples',file), resolve(dir,file))
  const projects = ['chromium','firefox','webkit'].map(browserName => {
    const executablePath = process.env[browserName.toUpperCase()]
    if (!executablePath) throw Error('Missing browser: ' + browserName)
    return {name:browserName, use:{browserName,launchOptions:{executablePath}}}
  })
  const config = {projects,workers:1,reporter:'line',outputDir:'./artifacts'}
  await writeFile(resolve(dir, 'playwright.config.mjs'), 'export default ' + JSON.stringify(config))
  const result = spawnSync(process.execPath, [resolve('bench/node_modules/@playwright/test/cli.js'), 'test'], {cwd:dir,stdio:'inherit',timeout:120000})
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} finally {
  await rm(dir,{recursive:true,force:true})
}
