/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  assertPainted,
  waitForBounds,
  waitForMeasuredCapsule
} from './fixtures/capsule-multi-layout.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const electronExecutable = require('electron')
const SCRATCH_PREFIX = 'capsule-multi-window-'
const TEST_TIMEOUT_MS = 90_000

if (process.versions.electron) {
  void runElectronPhase().catch((error) => {
    console.error(error)
    require('electron').app.exit(1)
  })
} else {
  await runAcrossRestarts()
}

async function runAcrossRestarts() {
  assert.ok(process.env.PI_SCRATCH_DIR, 'Run through scripts/run-with-test-scratch.mjs')
  const scratchParent = resolve(process.env.PI_SCRATCH_DIR)
  const scratch = await mkdtemp(join(scratchParent, SCRATCH_PREFIX))
  assertOwnedScratch(scratch, scratchParent)
  const env = await prepareIsolatedFixtures(scratch)
  try {
    await runPhase('persist', env)
    await runPhase('restore', env)
    console.log('PASS: capsule BrowserWindow layout and persisted settings')
  } finally {
    await rm(assertOwnedScratch(scratch, scratchParent), { recursive: true, force: true })
  }
}

async function prepareIsolatedFixtures(scratch) {
  const home = join(scratch, 'fake-home')
  const userData = join(scratch, 'user-data')
  const claudeConfig = join(home, '.claude')
  const xdgDataHome = join(home, '.local', 'share')
  const quotaFile = join(scratch, 'fixtures', 'antigravity-quota.json')
  const sessionFile = join(home, '.codex', 'sessions', 'fixture.jsonl')
  const authFile = join(home, '.codex', 'auth.json')
  await Promise.all([
    mkdir(join(userData), { recursive: true }),
    mkdir(dirname(sessionFile), { recursive: true }),
    mkdir(dirname(quotaFile), { recursive: true }),
    mkdir(claudeConfig, { recursive: true }),
    mkdir(xdgDataHome, { recursive: true }),
    mkdir(join(home, 'AppData', 'Roaming'), { recursive: true }),
    mkdir(join(home, 'AppData', 'Local'), { recursive: true })
  ])
  await writeFile(
    join(userData, 'codex-status-state.json'),
    JSON.stringify({
      settings: {
        capsuleContentMode: 'single',
        capsuleMinimalMode: false,
        autoKeep5hWindow: false,
        launchAtLogin: false,
        activityEnabled: false
      },
      window: { viewMode: 'capsule' },
      panel: {}
    }),
    'utf8'
  )
  await writeFile(sessionFile, codexFixture(), 'utf8')
  await writeFile(
    authFile,
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'isolated-smoke-token', account_id: 'isolated-smoke' }
    }),
    'utf8'
  )
  await writeFile(quotaFile, antigravityFixture(), 'utf8')
  return {
    ...process.env,
    CODEX_STATUS_CAPSULE_SMOKE_ROOT: scratch,
    CODEX_STATUS_CAPSULE_SMOKE_USER_DATA: userData,
    USERPROFILE: home,
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: claudeConfig,
    XDG_DATA_HOME: xdgDataHome,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    ANTIGRAVITY_QUOTA_FILE: quotaFile,
    ELECTRON_DISABLE_SECURITY_WARNINGS: 'true'
  }
}

function codexFixture() {
  return `${JSON.stringify({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: 0, window_minutes: 300 },
        secondary: { used_percent: 100, window_minutes: 10080 }
      }
    }
  })}\n`
}

function antigravityFixture(period = 'weekly') {
  const now = new Date()
  const resetInMs = period === '5h' ? 3_600_000 : 86_400_000
  return JSON.stringify({
    fetchedAt: now.toISOString(),
    pollIntervalMs: 180_000,
    payload: {
      response: {
        groups: [
          {
            displayName: 'Gemini Models',
            buckets: [
              {
                window: period,
                remainingFraction: 1,
                resetTime: new Date(now.getTime() + resetInMs).toISOString()
              }
            ]
          }
        ]
      }
    }
  })
}

async function runPhase(phase, env) {
  const childEnv = { ...env, CODEX_STATUS_CAPSULE_SMOKE_PHASE: phase }
  const result = await new Promise((resolveResult, reject) => {
    const child = spawn(electronExecutable, [fileURLToPath(import.meta.url)], {
      cwd: ROOT,
      env: childEnv,
      stdio: 'inherit',
      windowsHide: true
    })
    const watchdog = setTimeout(() => child.kill(), TEST_TIMEOUT_MS)
    child.once('error', reject)
    child.once('close', (code, signal) => {
      clearTimeout(watchdog)
      resolveResult({ code, signal })
    })
  })
  assert.equal(result.signal, null, `${phase} Electron phase terminated by ${result.signal}`)
  assert.equal(result.code, 0, `${phase} Electron phase exited with ${result.code}`)
}

async function runElectronPhase() {
  assert.ok(process.env.CODEX_STATUS_CAPSULE_SMOKE_ROOT, 'Missing isolated smoke directory')
  const { app, BrowserWindow, screen } = require('electron')
  app.setPath('userData', process.env.CODEX_STATUS_CAPSULE_SMOKE_USER_DATA)
  await app.whenReady()
  blockExternalRequests()
  disableRealUserSettings(app)
  app.on('before-quit', (event) => event.preventDefault())

  try {
    await import(pathToFileURL(join(ROOT, 'out', 'main', 'index.js')).href)
    const window = await waitForCapsuleWindow(BrowserWindow)
    const api = await waitForCapsuleApi(window)
    if (process.env.CODEX_STATUS_CAPSULE_SMOKE_PHASE === 'persist') {
      const sizes = await verifyPersistPhase(api, window, screen)
      console.log(
        `PASS: ${process.env.CODEX_STATUS_CAPSULE_SMOKE_PHASE} layout=${sizes.horizontal} left=${sizes.left} right=${sizes.right}`
      )
    } else {
      await verifyRestorePhase(api, window, screen)
      console.log(`PASS: ${process.env.CODEX_STATUS_CAPSULE_SMOKE_PHASE}`)
    }

    app.exit(0)
  } catch (error) {
    console.error(error)
    app.exit(1)
  }
}

function blockExternalRequests() {
  globalThis.fetch = async () => {
    return new Response('', { status: 503 })
  }
  require('electron').net.fetch = async () => {
    return new Response('', { status: 503 })
  }
  require('electron').session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const local = details.url.startsWith('file:') || details.url.startsWith('data:')
    callback({ cancel: !local })
  })
}

function disableRealUserSettings(app) {
  app.getLoginItemSettings = () => ({ openAtLogin: false })
  app.setLoginItemSettings = () => {}
}

async function verifyPersistPhase(api, window, screen) {
  const initial = await api.bootstrap()
  assert.equal(initial.role, 'capsule')
  await api.updateSettings({ capsuleContentMode: 'multi', autoKeep5hWindow: false })
  const horizontal = await waitForMeasuredCapsule(window, false)
  await assertWindowVisibleAndInside(window, screen)
  await assertPainted(window)

  const left = await verifyDock(api, window, screen, 'left')
  await verifyVerticalFiveHourOnly(api, window)
  await verifyResizeDuringOrbDrag(api, window, screen)
  await moveCapsuleToCenter(api, screen)
  await waitForMeasuredCapsule(window, false)
  const right = await verifyDock(api, window, screen, 'right')
  await moveCapsuleToCenter(api, screen)
  const restored = await waitForMeasuredCapsule(window, false)
  await api.setCapsuleMinimal({ enabled: true, size: { width: 48, height: 48 } })
  await waitForBounds(window, { width: 48, height: 48 })
  await api.setCapsuleMinimal({ enabled: false })
  await waitForBounds(window, restored.bounds)
  await assertWindowVisibleAndInside(window, screen)
  await verifyMinimalWindowAnchor(api, window, screen)
  await delay(500)
  return {
    horizontal: `${horizontal.bounds.width}x${horizontal.bounds.height}`,
    left: `${left.bounds.width}x${left.bounds.height}`,
    right: `${right.bounds.width}x${right.bounds.height}`
  }
}

async function verifyMinimalWindowAnchor(api, window, screen) {
  const area = screen.getPrimaryDisplay().workArea
  window.setPosition(area.x, area.y)
  await waitUntil(async () => {
    const { window: position } = await api.bootstrap()
    return position.x === area.x && position.y === area.y
  })
  const full = window.getBounds()
  const centerX = full.x + Math.max(full.width, 50) / 2
  const centerY = full.y + Math.max(full.height, 50) / 2
  let drawingBounds
  for (const size of [40, 50, 40]) {
    const anchor = await api.setCapsuleMinimal({
      enabled: true,
      size: { width: size, height: size },
      anchorSize: 50
    })
    const nativeSize = process.platform === 'win32' ? 64 : size
    await waitForBounds(window, { width: nativeSize, height: nativeSize })
    const bounds = window.getContentBounds()
    if (process.platform === 'win32') {
      assert.equal(anchor.size, nativeSize)
      drawingBounds ??= bounds
      assert.deepEqual(bounds, drawingBounds)
    }
    assert.ok(Math.abs(bounds.x + (anchor?.x ?? bounds.width / 2) - centerX) <= 1)
    assert.ok(Math.abs(bounds.y + (anchor?.y ?? bounds.height / 2) - centerY) <= 1)
    const { window: saved } = await api.bootstrap()
    assert.deepEqual(
      [saved.x, saved.y],
      [full.x, full.y],
      'minimal resizing preserves the full capsule position'
    )
  }
  await api.setCapsuleMinimal({ enabled: false })
  assert.deepEqual(await waitForBounds(window, full), full)
}

async function verifyResizeDuringOrbDrag(api, window, screen) {
  const area = screen.getPrimaryDisplay().workArea
  const preferences = await api.bootstrap()
  assert.equal(preferences.window.viewMode, 'orb')
  assert.equal(preferences.window.dockEdge, 'left')
  const before = window.getBounds()

  await api.moveCapsuleWindow({
    screenX: area.x + 408,
    screenY: before.y + 20,
    offsetX: 8,
    offsetY: 20
  })
  await waitUntil(() => window.getBounds().x >= area.x + 390)
  const duringDrag = window.getBounds()
  const refreshedHeight = duringDrag.height + 18
  await api.setCapsuleSize({
    width: duringDrag.width,
    height: refreshedHeight,
    viewMode: 'orb',
    contentMode: 'multi'
  })
  assert.deepEqual(window.getBounds(), duringDrag, 'measured resize must wait for drag completion')

  await api.moveCapsuleWindow({
    screenX: area.x + 428,
    screenY: before.y + 32,
    offsetX: 8,
    offsetY: 20
  })
  await waitUntil(() => window.getBounds().x >= area.x + 410)
  assert.equal(window.getBounds().height, duringDrag.height)
  window.hide()
  await waitUntil(async () => (await api.bootstrap()).window.viewMode === 'capsule')
  window.show()

  const settled = await waitForMeasuredCapsule(window, false)
  const afterHideFinish = window.getBounds()
  await api.finishCapsuleWindowDrag()
  assert.deepEqual(
    window.getBounds(),
    afterHideFinish,
    'pointer cancel after hide must be idempotent'
  )
  const finalPreferences = await api.bootstrap()
  assert.equal(finalPreferences.window.viewMode, 'capsule')
  assert.equal(finalPreferences.window.dockEdge, undefined)
  assert.ok(
    settled.bounds.x > area.x + 100,
    'final pointer location should undock away from the left edge'
  )
}

async function verifyVerticalFiveHourOnly(api, window) {
  const quotaFile = process.env.ANTIGRAVITY_QUOTA_FILE
  const { settings } = await api.bootstrap()
  await writeFile(quotaFile, antigravityFixture('5h'), 'utf8')
  await api.refreshStatus()
  for (const theme of ['cyber', 'memphis']) {
    await api.updateSettings({ theme })
    await waitUntil(() =>
      window.webContents.executeJavaScript(
        `document.querySelector('.app-shell--capsule')?.dataset.theme === ${JSON.stringify(theme)}`
      )
    )
    const compact = await waitForMeasuredCapsule(window, true, '5h-only')
    const textWidth = compact.groups[1].fiveHour.range.width
    assert.ok(textWidth <= compact.bounds.width - 2, `${theme}: 5h 100% uses ${textWidth}px`)
  }
  await api.updateSettings({ theme: settings.theme })
  await writeFile(quotaFile, antigravityFixture(), 'utf8')
  await api.refreshStatus()
  await waitForMeasuredCapsule(window, true)
}

async function verifyDock(api, window, screen, edge) {
  await dockCapsule(api, window, screen, edge)
  const preferences = await api.bootstrap()
  assert.equal(
    preferences.window.viewMode,
    'orb',
    `Dock ${edge} did not settle: prefs=${JSON.stringify(preferences.window)} bounds=${JSON.stringify(window.getBounds())} workArea=${JSON.stringify(screen.getPrimaryDisplay().workArea)}`
  )
  assert.equal(preferences.window.dockEdge, edge)
  const layout = await waitForMeasuredCapsule(window, true)
  await assertWindowVisibleAndInside(window, screen)
  await assertPainted(window)
  return layout
}

async function verifyRestorePhase(api, window, screen) {
  const restored = await api.bootstrap()
  assert.equal(restored.role, 'capsule')
  assert.equal(restored.settings.capsuleContentMode, 'multi')
  assert.equal(restored.window.viewMode, 'capsule')
  assert.equal(restored.window.dockEdge, undefined)
  await waitForMeasuredCapsule(window, false)
  await assertWindowVisibleAndInside(window, screen)
  await assertPainted(window)
}

async function assertWindowVisibleAndInside(window, screen) {
  await waitUntil(() => window.isVisible())
  const bounds = window.getBounds()
  const area = screen.getDisplayMatching(bounds).workArea
  assert.ok(
    bounds.x >= area.x && bounds.y >= area.y,
    `Window starts outside work area: ${JSON.stringify(bounds)} / ${JSON.stringify(area)}`
  )
  assert.ok(
    bounds.x + bounds.width <= area.x + area.width &&
      bounds.y + bounds.height <= area.y + area.height,
    `Window ends outside work area: ${JSON.stringify(bounds)} / ${JSON.stringify(area)}`
  )
}

async function dockCapsule(api, window, screen, edge) {
  const area = screen.getPrimaryDisplay().workArea
  const screenX = edge === 'left' ? area.x + 4 : area.x + area.width - 4
  await api.moveCapsuleWindow({ screenX, screenY: area.y + 140, offsetX: 8, offsetY: 8 })
  await api.finishCapsuleWindowDrag()
  await waitUntil(() => {
    const current = window.getBounds()
    return edge === 'left'
      ? current.x <= area.x + 40
      : current.x + current.width >= area.x + area.width - 40
  })
}

async function moveCapsuleToCenter(api, screen) {
  const area = screen.getPrimaryDisplay().workArea
  await api.moveCapsuleWindow({
    screenX: area.x + Math.round(area.width / 2),
    screenY: area.y + Math.round(area.height / 2),
    offsetX: 20,
    offsetY: 20
  })
  await api.finishCapsuleWindowDrag()
  await waitUntil(async () => (await api.bootstrap()).window.viewMode === 'capsule')
}

async function waitForCapsuleWindow(BrowserWindow) {
  return waitUntil(() => {
    const window = BrowserWindow.getAllWindows().find((candidate) => {
      try {
        return new URL(candidate.webContents.getURL()).searchParams.get('window') === 'capsule'
      } catch {
        return false
      }
    })
    if (!window || window.isDestroyed()) throw new Error('Capsule BrowserWindow not created yet')
    return window
  })
}

async function waitForCapsuleApi(window) {
  return waitUntil(async () => {
    const result = await window.webContents.executeJavaScript(`
      window.codexStatus ? window.codexStatus.bootstrap().then((payload) => ({ ready: true, role: payload.role })) : null
    `)
    assert.equal(result?.role, 'capsule')
    return Object.fromEntries(
      [
        'bootstrap',
        'refreshStatus',
        'updateSettings',
        'setCapsuleSize',
        'setCapsuleMinimal',
        'moveCapsuleWindow',
        'finishCapsuleWindowDrag'
      ].map((method) => [
        method,
        (...args) =>
          window.webContents.executeJavaScript(
            `window.codexStatus[${JSON.stringify(method)}](...${JSON.stringify(args)})`
          )
      ])
    )
  })
}

async function waitUntil(read, attempts = 120) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const value = await read()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(50)
  }
  throw lastError ?? new Error('Timed out waiting for capsule smoke condition')
}

function assertOwnedScratch(directory, parent) {
  const target = resolve(directory)
  if (dirname(target) !== resolve(parent) || !basename(target).startsWith(SCRATCH_PREFIX)) {
    throw new Error('Refusing to access a scratch directory outside this test')
  }
  return target
}
