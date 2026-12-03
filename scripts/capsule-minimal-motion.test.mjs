/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { build } from 'esbuild'
import { resolveCapsuleMinimalBounds } from '../src/main/windows/capsule-minimal-bounds.ts'

const fixtureEntry = fileURLToPath(
  new URL('./fixtures/capsule-motion-renderer.jsx', import.meta.url)
)
const captureDir = process.argv
  .find((arg) => arg.startsWith('--capture='))
  ?.slice('--capture='.length)
const expectedScale = app.commandLine.getSwitchValue('force-device-scale-factor')
const states = {
  empty: { size: 40, text: '--', tracks: 1 },
  api: { size: 40, text: '--', tracks: 0 },
  weekly: { size: 50, text: '97', tracks: 2 },
  zero: { size: 50, text: '0', tracks: 2 }
}

function snapshot(kind, agentId = 'codex') {
  const remaining = Number(states[kind].text)
  return {
    agentId,
    available: true,
    isRefreshing: false,
    canRefresh: false,
    authMode: kind === 'api' ? 'api' : 'chatgpt',
    rateLimitSource: 'official',
    generatedAt: new Date().toISOString(),
    sourceHost: 'fixture',
    issues: [],
    filesScanned: 0,
    rateLimits: Number.isFinite(remaining)
      ? [
          {
            id: 'weekly',
            label: '7d',
            windowMinutes: 7 * 24 * 60,
            remainingPercent: remaining,
            usedPercent: 100 - remaining
          }
        ]
      : []
  }
}

async function buildFixture(directory) {
  await build({
    entryPoints: { fixture: fixtureEntry },
    outdir: directory,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }
  })
  const html = join(directory, 'index.html')
  await writeFile(
    html,
    '<meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><div id="root"></div><script src="fixture.js"></script>'
  )
  const preload = join(directory, 'motion.cjs')
  await writeFile(
    preload,
    [
      "const { contextBridge, ipcRenderer } = require('electron')",
      "contextBridge.exposeInMainWorld('motionWindow', {",
      "  resize: (payload) => ipcRenderer.invoke('motion:resize', payload),",
      "  bounds: () => ipcRenderer.sendSync('motion:bounds')",
      '})'
    ].join('\n')
  )
  return { preload, html }
}

async function waitFor(web, expression) {
  for (let attempt = 0; attempt < 380; attempt++) {
    if (await web.executeJavaScript('Boolean(' + expression + ')')) return
    await delay(20)
  }
  const last = await web.executeJavaScript(`({
    stage: document.querySelector('.capsule')?.className, viewport: [innerWidth, innerHeight],
    payloads: window.memoryFixture?.capsuleMinimalPayloads, bounds: window.motionWindow.bounds()
  })`)
  throw new Error('Timed out waiting for ' + expression + ' ' + JSON.stringify(last))
}

const change = (kind, at = 0, agentId) => ({ at, snapshot: snapshot(kind, agentId) })
const sample = (web, changes, duration = 320) =>
  web.executeJavaScript(
    'window.sampleCapsuleMotion(' + JSON.stringify(changes) + ',' + duration + ')'
  )

function assertStable(frames, expected, label) {
  assert.ok(frames.length >= 5, label + ' samples intermediate animation frames')
  for (const frame of frames) {
    const detail = label + ' ' + JSON.stringify(frame)
    assert.ok(frame.stableBall, detail)
    assert.ok(frame.overflow <= 0.05 && frame.nativeDelta <= 1, detail)
    assert.ok(
      Math.abs(frame.center[0] - expected[0]) <= 1 && Math.abs(frame.center[1] - expected[1]) <= 1,
      detail
    )
  }
}

function assertSettled(frame, kind) {
  const { size, text, tracks } = states[kind]
  assert.equal(frame.text, text)
  assert.equal(frame.activeTracks, tracks)
  assert.ok(Math.abs(frame.width - size) <= 1, 'final diameter ' + frame.width)
  // Windows 在分数缩放时会把矩形的两侧分别向外取整。
  assert.ok(Math.abs(frame.nativeWidth - size) / 2 <= 1, 'final native width ' + frame.nativeWidth)
  assert.ok(frame.valueOpacity >= 0.99)
}

async function recordTransition(web, label, run) {
  if (!captureDir) return run()
  const images = [{ time: 0, png: (await web.capturePage()).toPNG() }]
  const start = performance.now()
  const paint = (_event, _rect, image) =>
    images.push({ time: performance.now() - start, png: image.toPNG() })
  web.on('paint', paint)
  try {
    return await run()
  } finally {
    web.removeListener('paint', paint)
    images.push({ time: performance.now() - start, png: (await web.capturePage()).toPNG() })
    const directory = join(resolve(captureDir), label)
    await mkdir(directory, { recursive: true })
    const timeline = []
    for (const [i, image] of images.entries()) {
      const file = String(i).padStart(2, '0') + '.png'
      await writeFile(join(directory, file), image.png)
      timeline.push({ file, time: Math.round(image.time) })
    }
    await writeFile(join(directory, 'frames.json'), JSON.stringify(timeline))
  }
}

async function verifyDirections(web, anchor, location) {
  let from = 'empty'
  for (const to of ['api', 'weekly', 'empty', 'weekly', 'api', 'empty']) {
    const label = [location, from, to].join('-')
    const frames = await recordTransition(web, label, () => sample(web, [change(to)]))
    assertStable(frames, anchor, label)
    assertSettled(frames.at(-1), to)
    if (states[from].size !== states[to].size) {
      assert.ok(
        frames.some((f) => f.width > 41 && f.width < 49),
        label + ' animates diameter'
      )
    } else {
      assert.ok(
        frames.some((f) => f.fadingTrack),
        label + ' fades the empty track'
      )
      assert.ok(
        frames.every((f) => f.text === '--' && f.valueOpacity >= 0.99),
        label + ' keeps its text'
      )
    }
    from = to
  }
}

async function verifyInterruptions(web, anchor) {
  const rapid = await sample(
    web,
    [change('weekly'), change('empty', 55), change('weekly', 110)],
    430
  )
  assertStable(rapid, anchor, 'rapid reversal')
  assertSettled(rapid.at(-1), 'weekly')
  assert.ok(rapid.some((f) => f.width > 41 && f.width < 49))
  const zero = await sample(web, [change('zero')])
  assertSettled(zero.at(-1), 'zero')
  assert.ok(
    zero
      .filter((f) => f.text === '0')
      .every((f) => !f.hasArc && !f.hasOldNumber && f.valueOpacity >= 0.99)
  )

  await sample(web, [change('weekly')])
  const switched = await sample(web, [change('empty', 0, 'claude')])
  assertSettled(switched.at(-1), 'empty')
  assert.ok(switched.some((f) => f.fadingTrack))
  assert.ok(switched.filter((f) => f.text === '--').every((f) => !f.hasArc && !f.hasOldNumber))
  const api = await sample(web, [change('api')])
  assert.ok(api.some((f) => f.fadingTrack))
  assert.ok(api.every((f) => f.text === '--' && f.valueOpacity >= 0.99))

  web.debugger.attach('1.3')
  try {
    await web.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    })
    const reduced = await sample(web, [change('weekly')])
    assertSettled(reduced.at(-1), 'weekly')
    assert.ok(reduced.every((f) => f.activeMotion === 0 && (f.width <= 41 || f.width >= 49)))
  } finally {
    await web.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] })
    web.debugger.detach()
  }
  const hover = await sample(web, [change('empty'), { at: 55, hover: true }], 430)
  assert.ok(hover.at(-1).full, 'pointer entry restores the full capsule')
  assert.equal(
    await web.executeJavaScript('memoryFixture.capsuleMinimalPayloads.at(-1).enabled'),
    false
  )
}

async function verifyLocation(fixture, location) {
  const area = screen.getPrimaryDisplay().workArea
  const full =
    location === 'corner'
      ? { x: area.x, y: area.y, width: 40, height: 40 }
      : {
          x: area.x + Math.floor(area.width / 2) - 90,
          y: area.y + Math.floor(area.height / 2) - 20,
          width: 180,
          height: 40
        }
  const win = new BrowserWindow({
    ...full,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false, preload: fixture.preload }
  })
  const web = win.webContents
  web.setFrameRate(60)
  let center = [full.x + full.width / 2, full.y + full.height / 2]
  const bounds = (event) => {
    event.returnValue = win.getContentBounds()
  }
  ipcMain.on('motion:bounds', bounds)
  ipcMain.handle('motion:resize', (_event, payload) => {
    if (!payload.enabled) {
      win.setBounds(full)
      return
    }
    assert.equal(payload.anchorSize, 50)
    const next = resolveCapsuleMinimalBounds(
      { ...payload.size, anchorSize: payload.anchorSize, centerX: center[0], centerY: center[1] },
      area
    )
    center = [next.centerX, next.centerY]
    win.setBounds(next)
  })
  try {
    const url = pathToFileURL(fixture.html)
    url.search = new URLSearchParams({
      role: 'capsule',
      snapshot: JSON.stringify(snapshot('empty'))
    })
    await win.loadURL(url.href)
    await waitFor(
      web,
      "document.querySelector('.capsule--minimal') && memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled && motionWindow.bounds().width <= 42"
    )
    await delay(300)
    const scale = await web.executeJavaScript('devicePixelRatio')
    if (expectedScale) assert.equal(scale, Number(expectedScale))
    await verifyDirections(web, center, location)
    if (location === 'center') await verifyInterruptions(web, center)
    console.log('PASS ' + location + ', devicePixelRatio=' + scale + ', six transitions')
  } finally {
    ipcMain.removeHandler('motion:resize')
    ipcMain.removeListener('motion:bounds', bounds)
    win.destroy()
  }
}

async function run() {
  assert.ok(process.env.PI_SCRATCH_DIR, 'Run through run-with-test-scratch.mjs')
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'minimal-motion-'))
  app.setPath('userData', join(directory, 'user-data'))
  const fixture = await buildFixture(directory)
  await app.whenReady()
  for (const location of ['center', 'corner']) await verifyLocation(fixture, location)
}

app.disableHardwareAcceleration()
app.on('window-all-closed', () => {})
const timeout = setTimeout(() => {
  console.error('Motion test timed out')
  app.exit(1)
}, 60_000)
run().then(
  () => {
    clearTimeout(timeout)
    app.exit(0)
  },
  (error) => {
    clearTimeout(timeout)
    console.error(error)
    app.exit(1)
  }
)
