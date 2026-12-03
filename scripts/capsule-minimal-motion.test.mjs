/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, screen } from 'electron'
import {
  buildFixture,
  sample,
  snapshot,
  states,
  waitFor
} from './fixtures/capsule-motion-window.mjs'
import {
  applyCapsuleMinimalWindow,
  resolveCapsuleMinimalBounds
} from '../src/main/windows/capsule-minimal-bounds.ts'
import { CAPSULE_MINIMAL_MAX_SIZE } from '../src/shared/capsule.ts'

const captureDir = process.argv
  .find((arg) => arg.startsWith('--capture='))
  ?.slice('--capture='.length)
const expectedScale = app.commandLine.getSwitchValue('force-device-scale-factor')
const change = (kind, at = 0, agentId) => ({ at, snapshot: snapshot(kind, agentId) })

function assertStable(frames, expected, label) {
  assert.ok(frames.length >= 5, label + ' samples intermediate animation frames')
  for (const frame of frames) {
    const detail = label + ' expected center ' + expected + ' ' + JSON.stringify(frame)
    assert.ok(frame.stableBall, detail)
    if (process.platform === 'win32') {
      assert.deepEqual(frame.nativeBounds, frames[0].nativeBounds, label)
      assert.ok(
        frame.center.every((axis, i) => Math.abs(axis - frames[0].center[i]) < 0.05),
        detail
      )
    }
    assert.ok(frame.overflow <= 0.05 && frame.nativeDelta <= 1, detail)
    assert.ok(
      frame.center.every((axis, i) => Math.abs(axis - expected[i]) <= 1.0001),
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
  const nativeSize = process.platform === 'win32' ? CAPSULE_MINIMAL_MAX_SIZE : size
  assert.ok(
    Math.abs(frame.nativeWidth - nativeSize) / 2 <= 1,
    'final native width ' + frame.nativeWidth
  )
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

async function verifyLargeCorner(web) {
  const initial = (await sample(web, [], 30))[0]
  for (const [count, diameter] of [
    [3, 60],
    [4, 64],
    [0, 40]
  ]) {
    const data = snapshot('empty')
    data.rateLimits = [300, 1440, 10080, 43200].slice(0, count).map((minutes, i) => ({
      id: String(minutes),
      label: String(minutes),
      windowMinutes: minutes,
      remainingPercent: 90 - i,
      usedPercent: 10 + i
    }))
    const frames = await sample(web, [{ at: 0, snapshot: data }])
    for (const frame of frames) {
      assert.deepEqual(frame.nativeBounds, initial.nativeBounds)
      assert.ok(frame.overflow <= 0.05)
    }
    const last = frames.at(-1)
    assert.ok(Math.abs(last.width - diameter) <= 0.05)
    // 角落的普通球圆心距边 25 DIP，直径 60/64 时只让出必要的 5/7 DIP。
    const inset = Math.max(0, diameter / 2 - 25)
    assert.ok(last.center.every((axis, i) => Math.abs(axis - initial.center[i] - inset) < 0.05))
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
  assert.ok(switched.some((f) => f.text === '--' && f.valueOpacity > 0.01 && f.valueOpacity < 0.99))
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

async function verifyDelayedInitialPlacement(web) {
  const frames = await sample(web, [], 450)
  assert.ok(
    frames.some((f) => f.full),
    'waits for the initial native placement before painting'
  )
  const visible = frames.filter((f) => !f.full)
  assert.ok(
    visible.some((f) => f.width < 49),
    'samples the first visible entrance frames'
  )
  for (const frame of visible) {
    assert.ok(frame.positioned && frame.regionOverflow <= 0.05, JSON.stringify(frame))
    assert.deepEqual(frame.nativeBounds, visible[0].nativeBounds)
  }
  const settled = visible.at(-1)
  assert.equal(settled.text, '85')
  assert.ok(Math.abs(settled.width - 50) <= 0.05)
  assert.ok(Math.abs(settled.center[0] - settled.nativeBounds[0] - 39) <= 0.05)
  assert.equal(
    await web.executeJavaScript(
      'memoryFixture.capsuleMinimalPayloads.filter(p => p.enabled).length'
    ),
    1
  )
  const away = await sample(web, [change('empty')])
  const back = await sample(web, [change('weekly')])
  assert.ok(away.some((f) => f.fadingTrack) && back.some((f) => f.fadingTrack))
  console.log('PASS delayed StrictMode entry, complete right-docked 85 double ring')
}

async function verifyLocation(fixture, location) {
  const area = screen.getPrimaryDisplay().workArea
  const strictEntry = location === 'right-entry'
  const full = strictEntry
    ? { x: area.x + area.width - 50, y: area.y + 100, width: 50, height: 110 }
    : location === 'corner'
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
  let session
  const bounds = (event) => {
    event.returnValue = { ...win.getContentBounds(), region: session?.drawing?.region }
  }
  ipcMain.on('motion:bounds', bounds)
  ipcMain.handle('motion:resize', async (_event, payload) => {
    if (!payload.enabled) {
      if (session?.drawing) win.setShape([])
      session = undefined
      win.setBounds(full)
      return
    }
    assert.equal(payload.anchorSize, 50)
    const first = !session
    session = {
      ...session,
      ...payload.size,
      anchorSize: payload.anchorSize,
      centerX: center[0],
      centerY: center[1]
    }
    if (process.platform === 'win32') {
      const result = applyCapsuleMinimalWindow(win, session, area)
      session = result.session
      center = [session.centerX, session.centerY]
      if (strictEntry && first) await delay(100)
      return result.anchor
    }
    const next = resolveCapsuleMinimalBounds(session, area)
    center = [next.centerX, next.centerY]
    win.setBounds(next)
  })
  try {
    const url = pathToFileURL(fixture.html)
    const initial = snapshot(strictEntry ? 'weekly' : 'empty')
    if (strictEntry) Object.assign(initial.rateLimits[0], { remainingPercent: 85, usedPercent: 15 })
    url.search = new URLSearchParams({
      role: 'capsule',
      ...(strictEntry && { strict: '1', dock: 'right' }),
      snapshot: JSON.stringify(initial)
    })
    await win.loadURL(url.href)
    await waitFor(
      web,
      "document.querySelector('.capsule--minimal') && memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled"
    )
    if (strictEntry) {
      await verifyDelayedInitialPlacement(web)
      return
    }
    await delay(300)
    const scale = await web.executeJavaScript('devicePixelRatio')
    if (expectedScale) assert.equal(scale, Number(expectedScale))
    await verifyDirections(web, center, location)
    if (location === 'center') await verifyInterruptions(web, center)
    if (location === 'corner' && process.platform === 'win32') await verifyLargeCorner(web)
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
  await app.whenReady()
  const fixture = await buildFixture(directory)
  for (const location of ['center', 'corner']) await verifyLocation(fixture, location)
  if (process.platform === 'win32') {
    await verifyLocation(await buildFixture(directory, 'development'), 'right-entry')
  }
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
