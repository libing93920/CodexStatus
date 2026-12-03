/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { applyCapsuleMinimalWindow } from '../src/main/windows/capsule-minimal-bounds.ts'
import { buildFixture, sample, snapshot, waitFor } from './fixtures/capsule-motion-window.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const captureArg = process.argv.find((arg) => arg.startsWith('--capture='))?.slice(10)
const captureDir = captureArg && resolve(root, captureArg)
if (captureDir) {
  const path = relative(root, captureDir)
  assert.ok(path && !isAbsolute(path) && !path.startsWith('..'), 'capture inside the project')
}

let probe, fixture, backdrop
async function startProbe() {
  const script = fileURLToPath(new URL('./fixtures/capsule-screen-probe.ps1', import.meta.url))
  probe = spawn(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit']
    }
  )
  const lines = createInterface({ input: probe.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]()
  await once(probe, 'spawn')
  return {
    send: (command) =>
      new Promise((done, fail) =>
        probe.stdin.write(JSON.stringify(command) + '\n', (error) => (error ? fail(error) : done()))
      ),
    async read() {
      const { done, value } = await lines.next()
      if (done) throw new Error('Desktop sampler exited before returning a result')
      const result = JSON.parse(value)
      if (result.error) throw new Error(result.error)
      return result
    }
  }
}

function createWindows(area, preload, onEntry) {
  const cursor = screen.getCursorScreenPoint()
  const width = 240,
    height = 140
  const x = cursor.x < area.x + area.width / 2 ? area.x + area.width - width - 16 : area.x + 16
  const y = cursor.y < area.y + area.height / 2 ? area.y + area.height - height - 16 : area.y + 16
  const options = {
    show: false,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true
  }
  backdrop = new BrowserWindow({ ...options, x, y, width, height, backgroundColor: '#13293f' })
  // 背景内模拟工作区右边缘，真实 HWND 仍在可安全采样的屏幕范围内。
  const testArea = { x: x + 32, y: y + 12, width: width - 64, height: height - 24 }
  const full = { x: testArea.x + testArea.width - 50, y: y + 15, width: 50, height: 110 }
  fixture = new BrowserWindow({
    ...options,
    ...full,
    parent: backdrop,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: { preload, backgroundThrottling: false }
  })
  let session
  ipcMain.on('motion:bounds', (event) => {
    event.returnValue = { ...fixture.getContentBounds(), region: session?.drawing?.region }
  })
  ipcMain.handle('motion:resize', async (_event, payload) => {
    if (!payload.enabled) {
      fixture.setShape([])
      fixture.setBounds(full)
      session = undefined
      return
    }
    const first = !session
    const applied = applyCapsuleMinimalWindow(
      fixture,
      {
        centerX: full.x + full.width / 2,
        centerY: full.y + full.height / 2,
        ...session,
        ...payload.size,
        anchorSize: payload.anchorSize
      },
      testArea
    )
    session = applied.session
    if (first) await onEntry()
    return applied.anchor
  })
}

async function showFixture(html) {
  await backdrop.loadURL('data:text/html,<body style="margin:0;background:%2313293f">')
  backdrop.showInactive()
  const url = pathToFileURL(html)
  const first = snapshot('weekly')
  Object.assign(first.rateLimits[0], { remainingPercent: 85, usedPercent: 15 })
  url.search = new URLSearchParams({
    role: 'capsule',
    strict: '1',
    dock: 'right',
    snapshot: JSON.stringify(first)
  })
  await fixture.loadURL(url.href)
  fixture.showInactive()
  backdrop.moveTop()
  fixture.moveTop()
  const web = fixture.webContents
  await waitFor(
    web,
    "document.querySelector('.capsule__minimal') && memoryFixture.capsuleMinimalPayloads.at(-1)?.enabled && !document.querySelector('.capsule__minimal').getAnimations().length"
  )
  const entry = await web.executeJavaScript(`(() => {
    const ball = document.querySelector('.capsule__minimal').getBoundingClientRect();
    return {left:ball.left, right:ball.right, anchored:!!document.querySelector('.capsule[data-drawing-anchor]'),
      region:window.motionWindow.bounds().region};
  })()`)
  assert.ok(
    entry.anchored &&
      entry.left >= entry.region.x - 0.05 &&
      entry.right <= entry.region.x + entry.region.width + 0.05,
    'entry: ' + JSON.stringify(entry)
  )
}

function handles() {
  const hwnd = (win) => win.getNativeWindowHandle().readUInt32LE(0)
  return { target: hwnd(fixture), backdrop: hwnd(backdrop) }
}

async function verifyDesktop(io, entryFrames) {
  const windows = handles()
  let status
  // Windows 确认两扇测试窗已覆盖采样区域，才允许读取桌面像素。
  for (let i = 0; i < 50; i++) {
    await io.send({ ...windows, action: 'ready' })
    status = await io.read()
    if (status.owned) break
    await delay(50)
  }
  assert.ok(status.owned, 'test-owned windows must cover the entire sample rectangle')
  const web = fixture.webContents
  const dpr = await web.executeJavaScript('devicePixelRatio')
  const finalRing = entryFrames.at(-1)
  assert.ok(
    entryFrames.some((f) => f.green === 0),
    'ball waits for the delayed native placement'
  )
  assert.ok(
    entryFrames.some((f) => f.greenWidth > 20 * dpr && f.greenWidth < 47 * dpr),
    'desktop sees the ring enter'
  )
  for (const frame of entryFrames.filter((f) => f.greenWidth >= 20 * dpr)) {
    assert.ok(
      Math.abs(frame.greenWidth - frame.greenHeight) <= 2,
      'entry ring cut: ' + JSON.stringify(frame)
    )
    assert.ok(
      Math.abs(
        frame.greenLeft + frame.greenWidth / 2 - finalRing.greenLeft - finalRing.greenWidth / 2
      ) <= 1.1
    )
    assert.ok(
      Math.abs(
        frame.greenTop + frame.greenHeight / 2 - finalRing.greenTop - finalRing.greenHeight / 2
      ) <= 1.1
    )
  }
  await web.executeJavaScript(
    "const marker = document.createElement('i'); marker.style.cssText='position:absolute;left:50%;top:50%;width:4px;height:4px;translate:-50% -50%;background:magenta;z-index:99;pointer-events:none';document.querySelector('.capsule__minimal').append(marker)"
  )
  await web.executeJavaScript(
    'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))'
  )
  await io.send({ ...windows, action: 'baseline' })
  const baseline = await io.read()
  assert.ok(baseline.markerPixels && baseline.passThrough)
  assert.equal(baseline.hitsAt23, true)
  assert.ok(Math.abs(baseline.greenWidth - 50 * dpr) <= 2, 'full ring after entering with 85')
  console.log(
    'PASS full → minimal (85), ' +
      entryFrames.length +
      ' desktop samples, final outer ring ' +
      baseline.greenWidth +
      '×' +
      baseline.greenHeight +
      ' physical px'
  )
  const reading = snapshot('weekly')
  Object.assign(reading.rateLimits[0], { remainingPercent: 89, usedPercent: 11 })
  await sample(web, [{ at: 0, snapshot: reading }], 240)
  let from = 'weekly'
  for (const [to, agent] of [
    ['api', 'claude'],
    ['empty', 'codex'],
    ['weekly', 'codex']
  ]) {
    const next = snapshot(to, agent)
    if (to === 'weekly')
      Object.assign(next.rateLimits[0], { remainingPercent: 89, usedPercent: 11 })
    const dir = captureDir && join(captureDir, from + '-to-' + to)
    if (dir) await mkdir(dir, { recursive: true })
    // 先让桌面采样器就绪，再触发动画，放大之前的第一帧也要纳入测量。
    await io.send({ ...windows, action: 'record', directory: dir })
    assert.ok((await io.read()).armed)
    const [frames, dom] = await Promise.all([
      io.read(),
      sample(web, [{ at: 70, snapshot: next }], 480)
    ])
    assert.equal(dom.at(-1).text, to === 'weekly' ? '89' : '--')
    assert.ok(frames.length >= 12)
    const drift = Math.max(
      ...frames.map((f) => Math.max(Math.abs(f.x - baseline.x), Math.abs(f.y - baseline.y)))
    )
    for (const f of frames) {
      assert.deepEqual(f.bounds, baseline.bounds)
      assert.ok(
        f.markerPixels && f.passThrough,
        'capsule center and transparent margin hit the correct windows'
      )
    }
    assert.ok(drift / dpr <= 1, 'center drift ' + drift + ' physical px at scale ' + dpr)
    assert.equal(frames.at(-1).hitsAt23, to === 'weekly', 'hit area follows the settled ball')
    if (from === 'weekly' || to === 'weekly') {
      assert.ok(
        frames.some((f) => f.green > 50) && frames.some((f) => f.green === 0),
        'actual desktop contains both quota states'
      )
      for (const axis of ['greenWidth', 'greenHeight']) {
        const extent = Math.max(...frames.map((f) => f[axis]))
        assert.ok(Math.abs(extent - 50 * dpr) <= 2, 'unclipped outer ring ' + axis + '=' + extent)
      }
    }
    if (dir) await writeFile(join(dir, 'frames.json'), JSON.stringify(frames))
    console.log(
      'PASS ' +
        from +
        ' → ' +
        to +
        ', ' +
        frames.length +
        ' desktop samples, max center drift ' +
        drift +
        ' physical px'
    )
    from = to
  }
  await sample(web, [{ at: 0, hover: true }], 450)
  await waitFor(web, "!document.querySelector('.capsule--minimal') && innerHeight > 100")
  await io.send({ ...windows, action: 'restored' })
  const restored = await io.read()
  assert.ok(
    restored.restored,
    'full capsule receives input beyond its previous shape: ' + JSON.stringify(restored)
  )
  console.log('PASS transparent margins and full window input region')
}

async function run() {
  if (process.platform !== 'win32') {
    console.log('SKIP Windows desktop capture')
    return
  }
  assert.ok(process.env.PI_SCRATCH_DIR, 'Run using run-with-test-scratch.mjs')
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'capsule-screen-'))
  app.setPath('userData', join(dir, 'user-data'))
  const { html, preload } = await buildFixture(dir, 'development')
  await app.whenReady()
  const io = await startProbe()
  const entry = Promise.withResolvers()
  const entryDir = captureDir && join(captureDir, 'full-to-minimal')
  if (entryDir) await mkdir(entryDir, { recursive: true })
  createWindows(screen.getPrimaryDisplay().workArea, preload, async () => {
    try {
      await io.send({ ...handles(), action: 'entry', directory: entryDir })
      assert.ok((await io.read()).armed)
      entry.resolve(io.read())
      // 故意延迟回执，覆盖 StrictMode 在 IPC 尚未返回时重新挂载 effect 的情况。
      await delay(70)
    } catch (error) {
      entry.reject(error)
      throw error
    }
  })
  const [, frames] = await Promise.all([showFixture(html), entry.promise])
  if (entryDir) await writeFile(join(entryDir, 'frames.json'), JSON.stringify(frames))
  await verifyDesktop(io, frames)
}
function finish(code) {
  clearTimeout(timeout)
  probe?.kill()
  if (fixture && !fixture.isDestroyed()) fixture.destroy()
  if (backdrop && !backdrop.isDestroyed()) backdrop.destroy()
  app.exit(code)
}
app.on('window-all-closed', () => {})
const timeout = setTimeout(() => {
  console.error('Visible capsule test timed out')
  finish(1)
}, 45_000)
run().then(
  () => finish(0),
  (error) => {
    console.error(error)
    finish(1)
  }
)
