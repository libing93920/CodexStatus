/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow } from 'electron'
import { build } from 'esbuild'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
assert.ok(process.env.PI_SCRATCH_DIR, 'Run through run-with-test-scratch.mjs')
const directory = await mkdtemp(join(resolve(process.env.PI_SCRATCH_DIR), 'renderer-memory-'))
app.setPath('userData', join(directory, 'user-data'))
app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
let window
let debuggerAttached = false
const timeout = setTimeout(() => {
  console.error('Renderer memory test timed out')
  app.exit(1)
}, 60_000)

async function createFixture(query) {
  const bundle = await build({
    entryPoints: [join(ROOT, 'scripts/fixtures/memory-renderer.jsx')],
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  await writeFile(join(directory, 'fixture.js'), bundle.outputFiles[0].text)
  await writeFile(
    join(directory, 'fixture.html'),
    `<!doctype html><meta charset="utf-8"><style>.panel__content{height:120px!important;overflow:auto!important}</style><div id="root"></div><script src="fixture.js"></script>`
  )
  await app.whenReady()
  window = new BrowserWindow({
    show: false,
    width: 560,
    height: 700,
    webPreferences: { offscreen: true, backgroundThrottling: false }
  })
  await window.loadURL(`${pathToFileURL(join(directory, 'fixture.html')).href}?${query}`)
  await waitFor("document.querySelector('.app-shell')")
}

const evaluate = (expression) => window.webContents.executeJavaScript(expression, true)

async function waitFor(expression) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await evaluate(expression)) return
    await delay(20)
  }
  throw new Error(`Timed out waiting for ${expression}`)
}

async function runCapsuleTicks() {
  await createFixture('role=capsule')
  await waitFor(
    "document.querySelector('.app-shell--capsule') && memoryFixture.activeIntervals() === 1"
  )
  assert.equal(await evaluate('memoryFixture.dateTimeFormatCount()'), 0)
  await evaluate('memoryFixture.tick(1000)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.dateTimeFormatCount()'), 0)
  window.destroy()
  window = undefined
  console.log('PASS capsule 1000 ticks create no date Intl instances')
}

async function runPanelTicksAndVisibility() {
  await createFixture('role=panel')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 1')
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    0,
    'hidden first load has no clock interval'
  )
  await evaluate('memoryFixture.resolveQueries(false)')
  await evaluate('memoryFixture.setVisible(true)')
  await waitFor('memoryFixture.activeIntervals() === 1')
  await evaluate('memoryFixture.tick(1000)')
  await delay(20)
  assert.ok((await evaluate('memoryFixture.dateTimeFormatCount()')) < 8)
  await evaluate('memoryFixture.setVisible(false)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 1)
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'duplicate show keeps one interval'
  )
  window.destroy()
  window = undefined
  console.log('PASS panel clock pauses while hidden and stays bounded across 1000 ticks')
}

async function runDeferredVisibilityRace() {
  await createFixture('role=panel&probe=true&reset=false')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 2')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  const base = await evaluate('memoryFixture.now()')
  await evaluate(`memoryFixture.setNow(${base + 60_000}); memoryFixture.setVisible(true)`)
  await waitFor('memoryFixture.activeIntervals() === 1')
  await waitFor(`Number(document.querySelector('#clock-probe').textContent) === ${base + 60_000}`)
  await evaluate('memoryFixture.resolveQueries(false)')
  await delay(20)
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'late false query cannot override show'
  )
  await evaluate('memoryFixture.setVisible(false)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 0)
  await evaluate(`memoryFixture.setNow(${base + 120_000}); memoryFixture.setVisible(true)`)
  await waitFor(`Number(document.querySelector('#clock-probe').textContent) === ${base + 120_000}`)
  assert.equal(
    await evaluate('memoryFixture.activeIntervals()'),
    1,
    'show immediately synchronizes the clock'
  )
  await evaluate('memoryFixture.setVisible(true)')
  assert.equal(await evaluate('memoryFixture.activeIntervals()'), 1)
  window.destroy()
  window = undefined
  console.log('PASS visibility query race, hide/show clock sync and duplicate show')
}

async function runHiddenPanelRetention() {
  await createFixture('role=panel&reset=false')
  await waitFor("document.querySelector('.panel') && memoryFixture.counts.panelReady > 0")
  await waitFor('memoryFixture.pendingQueries() >= 1')
  await evaluate('memoryFixture.resolveQueries(false)')
  await evaluate(
    "memoryFixture.emit('command', { type: 'show-panel-view', panelView: 'settings' })"
  )
  await waitFor("document.querySelector('.team-auth__field input')")
  await evaluate(`(() => {
    const input = document.querySelector('.team-auth__field input')
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    setter.call(input, 'unsaved draft')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.focus()
    const content = document.querySelector('.panel__content')
    content.scrollTop = 80
    window.__panelBefore = document.querySelector('.panel')
    window.__inputBefore = input
  })()`)
  await evaluate('memoryFixture.setVisible(false)')
  await evaluate(`memoryFixture.emit('snapshot', memoryFixture.makeSnapshot())`)
  await evaluate(
    `memoryFixture.emit('broadcast', { id: 'hidden-message', senderPeerId: 'peer', text: 'hidden' })`
  )
  await evaluate('memoryFixture.setVisible(true)')
  const state = await evaluate(`(() => ({
    samePanel: window.__panelBefore === document.querySelector('.panel'),
    sameInput: window.__inputBefore === document.querySelector('.team-auth__field input'),
    value: document.querySelector('.team-auth__field input').value,
    scrollTop: document.querySelector('.panel__content').scrollTop,
    writes: memoryFixture.counts.settingsWrites,
    snapshots: memoryFixture.listenerCount('snapshot'),
    broadcasts: memoryFixture.listenerCount('broadcast'),
    snapshotDeliveries: memoryFixture.deliveryCount('snapshot'),
    broadcastDeliveries: memoryFixture.deliveryCount('broadcast')
  }))()`)
  assert.equal(state.samePanel, true)
  assert.equal(state.sameInput, true)
  assert.equal(state.value, 'unsaved draft')
  assert.equal(state.scrollTop, 80)
  assert.equal(state.writes, 0, 'draft was not committed')
  assert.equal(state.snapshots, 1)
  assert.equal(state.broadcasts, 1)
  assert.ok(state.snapshotDeliveries > 0)
  assert.ok(state.broadcastDeliveries > 0)
  window.destroy()
  window = undefined
  console.log('PASS hidden panel retains subscriptions, DOM, scroll and unsaved draft')
}

async function runPanelUsageVisibility() {
  await createFixture('role=panel&reset=false')
  await waitFor('memoryFixture.counts.panelReady > 0 && memoryFixture.pendingQueries() > 0')
  await evaluate('memoryFixture.resolveQueries(false)')
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 0)

  await evaluate('memoryFixture.setVisible(true)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 0, 'transparent prepaint')
  await requestPanelReveal({ type: 'show-panel-view', panelView: 'details' })
  await evaluate('memoryFixture.resolveQueries(true)')
  await waitFor('memoryFixture.counts.tokenUsageReads === 3')

  await evaluate(`(() => {
    memoryFixture.setVisible(false)
    memoryFixture.setNow(memoryFixture.now() + 30_000)
    memoryFixture.emit('snapshot', memoryFixture.makeSnapshot())
  })()`)
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 3)
  await evaluate('memoryFixture.setVisible(true)')
  await requestPanelReveal({ type: 'show-panel-view', panelView: 'details' })
  await evaluate('memoryFixture.setVisible(false); memoryFixture.resolveQueries(true)')
  await delay(20)
  assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), 3, 'stale reveal response')
  await evaluate('memoryFixture.setVisible(true)')
  await requestPanelReveal({ type: 'reveal-panel' })
  await evaluate('memoryFixture.resolveQueries(true)')
  await waitFor('memoryFixture.counts.tokenUsageReads === 6')
  await verifyShortcutReopenKeepsTab()
  window.destroy()
  window = undefined
  console.log('PASS usage reads only after panel reveal and refreshes after reopen')
}

async function requestPanelReveal(command) {
  const ready = await evaluate('memoryFixture.counts.panelReady')
  await evaluate(`memoryFixture.emit('command', ${JSON.stringify(command)})`)
  await waitFor(`memoryFixture.counts.panelReady > ${ready} && memoryFixture.pendingQueries() > 0`)
}

async function verifyShortcutReopenKeepsTab() {
  const usageReads = await evaluate('memoryFixture.counts.tokenUsageReads')
  for (const [label, view] of [
    ['Team', 'team'],
    ['Settings', 'settings']
  ]) {
    await evaluate(`Array.from(document.querySelectorAll('[role=tab]'))
      .find((tab) => tab.textContent.trim() === ${JSON.stringify(label)}).click()`)
    await waitFor(`document.querySelector('.panel--${view}')`)
    await evaluate('memoryFixture.setVisible(false)')
    await evaluate('memoryFixture.setVisible(true)')
    await requestPanelReveal({ type: 'reveal-panel' })
    await evaluate('memoryFixture.resolveQueries(true)')
    assert.equal(
      await evaluate(
        `document.querySelector('[role=tab][aria-selected="true"]').textContent.trim()`
      ),
      label
    )
    assert.equal(await evaluate('memoryFixture.counts.tokenUsageReads'), usageReads)
  }
  console.log('PASS shortcut reveal keeps tabs selected inside the panel')
}

async function runTimezoneFormats() {
  await createFixture('role=panel&reset=false')
  await waitFor("document.querySelector('.panel')")
  window.webContents.debugger.attach('1.3')
  debuggerAttached = true
  const timestamp = '2020-01-10T01:30:00.000Z'
  const outputs = []
  for (const timezoneId of ['Asia/Shanghai', 'America/New_York', 'Pacific/Honolulu']) {
    await window.webContents.debugger.sendCommand('Emulation.setTimezoneOverride', { timezoneId })
    const formatted = await evaluate(
      `memoryFixture.formatAbsoluteDate(${JSON.stringify(timestamp)}, 'en-US')`
    )
    const expected = await evaluate(
      `memoryFixture.expectedAbsoluteDate(${JSON.stringify(timestamp)})`
    )
    assert.equal(formatted, expected, `${timezoneId} absolute date reflects the active zone`)
    outputs.push(formatted)
  }
  assert.equal(new Set(outputs).size, outputs.length)
  await window.webContents.debugger.detach()
  debuggerAttached = false
  window.destroy()
  window = undefined
  console.log('PASS date labels follow emulated timezone changes')
}

async function run() {
  await runCapsuleTicks()
  await runPanelTicksAndVisibility()
  await runDeferredVisibilityRace()
  await runHiddenPanelRetention()
  await runPanelUsageVisibility()
  await runTimezoneFormats()
}

run()
  .then(() => {
    clearTimeout(timeout)
    app.exit(0)
  })
  .catch((error) => {
    console.error(error)
    clearTimeout(timeout)
    if (debuggerAttached) window?.webContents.debugger.detach()
    window?.destroy()
    app.exit(1)
  })
