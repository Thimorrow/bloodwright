// Compare runtimes without changing the protocol, input checks, or Chromium flags.
// Node >= 22.18 runs this TypeScript file directly.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { strict as assert } from 'node:assert'

async function script(file: string, name: string) {
  const src = await readFile(file, 'utf8')
  return src.split('const ' + name + ': str = r#"')[1].split('"#')[0]
}

const dom = (await readFile('injected.blood', 'utf8')).split('const DOM_SCRIPT: str = r###"')[1].split('"###')[0]
const selector = await script('selectors.blood', 'SELECT_HEAD') + dom + '\nprobe.control=' + await script('forms.blood', 'CONTROL') + ';\n' + await script('selectors.blood', 'SELECT_TAIL')
const probe = selector + '(' + await script('actions.blood', 'PROBE') + ',"chromium")'
const watch = await script('watch.blood', 'WATCH')
const mode = process.env.SERIES_MODE
const dir = await mkdtemp(join(tmpdir(), 'direct-cdp-'))
const proc = spawn(process.env.CHROMIUM!, [
  '--remote-debugging-pipe', '--headless', '--no-first-run', '--no-default-browser-check',
  '--disable-background-networking', '--user-data-dir=' + dir, '--no-startup-window',
  '--disable-frame-rate-limit', '--run-all-compositor-stages-before-draw'
], { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] })
const exited = once(proc, 'exit')
const incoming = proc.stdio[4] as NodeJS.ReadableStream
const outgoing = proc.stdio[3] as NodeJS.WritableStream
incoming.setEncoding('utf8')
const chunks = incoming[Symbol.asyncIterator]()
let pending = '', sessionId = '', id = 0, tick = false, helper = ''
const loaded = new Set<string>()

async function receive() {
  while (!pending.includes('\0')) {
    const chunk = await chunks.next()
    if (chunk.done) throw Error('Chromium exited')
    pending += chunk.value
  }
  const end = pending.indexOf('\0')
  const msg = JSON.parse(pending.slice(0, end))
  pending = pending.slice(end + 1)
  if (msg.sessionId === sessionId) {
    if (msg.method === 'Page.lifecycleEvent' && msg.params.name === 'load') loaded.add(msg.params.loaderId)
    if (msg.method === 'Emulation.virtualTimeBudgetExpired') tick = true
  }
  return msg
}

async function call(method: string, params: object = {}) {
  outgoing.write(JSON.stringify({ id: ++id, method, params, sessionId: sessionId || undefined }) + '\0')
  while (true) {
    const msg = await receive()
    if (msg.id !== id) continue
    if (msg.error || msg.result?.exceptionDetails) throw Error(JSON.stringify(msg))
    return msg.result
  }
}

async function remote(expression: string) {
  return (await call('Runtime.evaluate', {expression})).result.objectId
}
async function invoke(objectId: string, functionDeclaration: string) {
  const response = await call('Runtime.callFunctionOn', {objectId, functionDeclaration, returnByValue: true, awaitPromise: true})
  return response.result.value
}

async function ready(selector: string, action: string, value = '') {
  helper ||= await remote(probe)
  const start = performance.now()
  for (;;) {
    const left = 3000 - Math.floor(performance.now() - start)
    if (left <= 0) throw Error(action + ' timeout')
    const args = [selector, action, value, left, mode === 'virtual'].map(arg => JSON.stringify(arg)).join(',')
    let result = await invoke(helper, 'function(){return this.run(' + args + ')}')
    if (result.startsWith('{')) {
      await call('Input.dispatchMouseEvent', {type:'mouseMoved', ...JSON.parse(result)})
      result = await invoke(helper, 'function(){return this.confirm()}')
    }
    if (result === 'ok' || result.startsWith('{')) return result
    if (mode === 'virtual') throw Error(result)
  }
}
async function run(round: number) {
  const names = Array.from({length:10}, (_,i) => 'Zoë "O\'Neil" 🐝 ' + round + '/' + i)
  const outputs = names.map(name => 'Hallo ' + name)
  const monitor = mode === 'pipeline' && await remote(watch + '("output",' + JSON.stringify(outputs) + ')')
  for (let i=0; i<10; i++) {
    await ready('#name','fill')
    await call('Input.insertText', {text:names[i]})
    const pos = JSON.parse(await ready('button','click'))
    for (const type of ['mousePressed', 'mouseReleased']) {
      await call('Input.dispatchMouseEvent', {type, button:'left', clickCount:1, ...pos})
    }
    if (mode === 'virtual') {
      tick = false
      await call('Emulation.setVirtualTimePolicy', {policy:'pauseIfNetworkFetchesPending',budget:50,maxVirtualTimeTaskStarvationCount:100})
      while (!tick) await receive()
    }
    if (!monitor) assert.equal(await ready('output','text',outputs[i]), 'ok')
  }
  if (monitor) {
    assert.equal(await invoke(monitor,'function(){return this.wait(3000)}'), 'ok')
    await invoke(monitor,'function(){return this.stop()}')
    await call('Runtime.releaseObject',{objectId:monitor})
  }
}

try {
  const {targetId} = await call('Target.createTarget',{url:'about:blank'})
  sessionId = (await call('Target.attachToTarget',{targetId,flatten:true})).sessionId
  await call('Page.enable')
  await call('Page.setLifecycleEventsEnabled',{enabled:true})
  const {loaderId} = await call('Page.navigate',{url:pathToFileURL(process.env.SERIES_FILE || 'bench/fixture.html').href})
  while (!loaded.has(loaderId)) await receive()
  if (mode === 'virtual') await call('Emulation.setVirtualTimePolicy',{policy:'pause'})
  await run(0)
  const elapsed = []
  for (let round=1; round<=5; round++) {
    const start = process.hrtime.bigint()
    await run(round)
    elapsed.push(Number(process.hrtime.bigint() - start))
  }
  console.log(JSON.stringify(elapsed))
} finally {
  outgoing.write(JSON.stringify({method:'Browser.close',params:{},id:++id}) + '\0')
  const timer = setTimeout(() => proc.kill('SIGKILL'),3000)
  await exited
  clearTimeout(timer)
  await rm(dir,{recursive:true,force:true})
}
