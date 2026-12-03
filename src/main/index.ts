import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  net,
  Menu,
  Tray,
  nativeImage,
  screen,
  powerMonitor,
  type MenuItemConstructorOptions,
  type Rectangle
} from 'electron'
import { randomUUID } from 'node:crypto'
import { watchFile, unwatchFile } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'

const APP_ICON_PATH = join(__dirname, '../../build/icon-1.png')
const TRAY_ICON_PATH = join(__dirname, '../../build/icon-2.png')
import {
  CAPSULE_DOCK_THRESHOLD,
  CAPSULE_DOCK_EDGE_GAP,
  CAPSULE_EDGE_GAP,
  CAPSULE_WINDOW_SIZE,
  CAPSULE_MINIMAL_MAX_SIZE,
  CAPSULE_MINIMAL_WINDOW_SIZE,
  CAPSULE_UNDOCK_THRESHOLD,
  DEFAULT_SETTINGS,
  DEFAULT_WINDOW_PREFERENCES,
  ORB_WINDOW_SIZE,
  PANEL_WINDOW_SIZE,
  createEmptySnapshot,
  createApiModeSnapshot,
  normalizeSettings,
  type AgentId,
  type AnnouncementState,
  type AntigravityGeminiQuota,
  type AntigravitySidecarStatus,
  type BroadcastMessage,
  type CapsuleContentSize,
  type CapsuleDragMovePayload,
  type CapsuleMinimalDrawingAnchor,
  type CapsuleMinimalPayload,
  type CapsuleQuotas,
  type DockEdge,
  type PanelFocusTarget,
  type PanelView,
  type RateLimitWindowSnapshot,
  type AppSettings,
  type PreferencesPayload,
  type RendererCommandPayload,
  type PersistedState,
  type RendererWindowRole,
  type ShowPanelOptions,
  type TeamPeer,
  type UsageSnapshot,
  type UsageWindow,
  type WindowPreferences
} from '../shared/capsule'
import { getCodexCapsuleQuota, getGeminiCapsuleQuota } from '../shared/capsule-quota'
import {
  ANNOUNCEMENT_PREFIX,
  acknowledgeAnnouncement,
  createAnnouncementState,
  markAnnouncementRead,
  parseAnnouncementText
} from '../shared/announcement'
import {
  collectCodexCapsuleUsageSnapshot,
  collectUsageSnapshot,
  invalidateQuotaCaches,
  resolveCodexAuthPath
} from './services/quota'
import {
  collectAntigravityUsageSnapshot,
  expireAntigravityQuotaSnapshot,
  getAntigravityGeminiQuota,
  getNextAntigravityQuotaExpiry,
  resolveAntigravityQuotaFilePath
} from './services/antigravity-quota'
import {
  ensureAntigravitySidecarInstalled,
  getAntigravitySidecarStatus
} from './services/antigravity-sidecar'
import {
  expireUsageCache,
  getCachedAgentTokenTotals,
  getCachedCostTotals,
  getCachedTokenTotals,
  getTokenUsage,
  getTokenUsageRange,
  warmAllAgentUsageTotals
} from './services/usage'
import { setRateLookup } from './services/rate'
import { fetchModelsDevRates, getPricingRate } from './services/pricing'
import { getSpendUsage } from './services/billing'
import { loadPersistedState, savePersistedState } from './services/state'
import { LanService, hashGroup, type PeerSnapshot } from './services/lan'
import { getActiveGeminiQuota } from './services/lan-peer-snapshot'
import {
  initAutoUpdater,
  checkForUpdates,
  downloadUpdate,
  installUpdate,
  setUpdaterProgressListener
} from './services/updater'
import { WindowKeeper } from './services/window-keeper'
import {
  createEmptyIslandSnapshot,
  getDisplayStatus,
  ISLAND_ALERT_DURATION_MS,
  shouldNavigateIslandTask,
  type IslandPresentation,
  type IslandSnapshot
} from '../shared/island'
import { CodexActivityService } from './services/codex-activity'
import { CapsuleWindowDiagnostics } from './services/capsule-window-diagnostics'
import {
  applyCapsuleMinimalWindow,
  resolveCapsuleMinimalBounds,
  type CapsuleMinimalSession
} from './windows/capsule-minimal-bounds'
import {
  formatDiagError,
  logDiag,
  perfEnd,
  perfStart,
  recordPerf,
  resolveDiagEnabled,
  resolveDiagLogDirectory,
  setDiagDirectory,
  startPerfReport
} from './services/diag-log'
import {
  islandDiagnostics,
  islandInteractiveDiagnostic,
  receiveIslandDiagnostics
} from './services/island-diagnostics'
import {
  getDefaultCodexHooksPath,
  installCodexHooks,
  uninstallCodexHooks
} from './services/codex-hook-installer'
import { resolveCodexExecutable } from './services/window-keeper-runner'
import {
  createIslandWindow,
  getIslandDisplay,
  positionIslandWindow,
  showIslandWindow,
  startIslandPointerTracking,
  stopIslandPointerTracking,
  type IslandWindowPlacement
} from './windows/island-window'
import { type IslandLayout, type IslandTaskbarPlacement } from '../shared/island-layout'
import type { WindowsTaskbarGeometry } from '../shared/island-taskbar'
import {
  DEFAULT_ISLAND_VIEWPORT,
  normalizeIslandViewportRequest,
  type IslandViewport
} from '../shared/island-viewport'
import { WindowsFullscreenMonitor, type FullscreenState } from './services/windows-fullscreen'
import { TeamActivityService } from './services/team-activity.ts'
import { configureUsageRetention } from './services/usage-retention.ts'
import { registerSessionCleaner } from './tools/session-cleaner/index.ts'
import { getPanelVisibility, subscribePanelVisibility } from './services/panel-visibility.ts'
import { createNetworkEgressService } from './services/network-egress.ts'
import { parseTeamIdentity } from '../shared/team-role.ts'
import { isTeamAdmin } from './services/admin-device.ts'
import {
  ACTIVITY_CHANNELS,
  MIN_IDLE_THRESHOLD_MINUTES,
  MAX_IDLE_THRESHOLD_MINUTES
} from '../shared/activity.ts'

const TEAM_ADMIN_DEVICE_CHECK_MS = 10_000
const ISLAND_NUDGE_STEP = 5

const CHANNELS = {
  bootstrap: 'codex-status:bootstrap',
  refresh: 'codex-status:refresh',
  networkEgress: 'codex-status:network-egress',
  updateSettings: 'codex-status:update-settings',
  closePanel: 'codex-status:close-panel',
  moveCapsuleWindow: 'codex-status:move-capsule-window',
  finishCapsuleWindowDrag: 'codex-status:finish-capsule-window-drag',
  openExternal: 'codex-status:open-external',
  panelReady: 'codex-status:panel-ready',
  capsuleReady: 'codex-status:capsule-ready',
  capsuleHoverVisible: 'codex-status:capsule-hover-visible',
  capsuleHoverReady: 'codex-status:capsule-hover-ready',
  showPanel: 'codex-status:show-panel',
  snapshotUpdated: 'codex-status:snapshot-updated',
  preferencesUpdated: 'codex-status:preferences-updated',
  command: 'codex-status:command',
  checkUpdate: 'codex-status:check-update',
  downloadUpdate: 'codex-status:download-update',
  installUpdate: 'codex-status:install-update',
  tokenUsage: 'codex-status:token-usage',
  spendUsage: 'codex-status:spend-usage',
  tokenUsageRange: 'codex-status:token-usage-range',
  setCapsuleSize: 'codex-status:set-capsule-size',
  setCapsuleMinimal: 'codex-status:set-capsule-minimal',
  updateProgress: 'codex-status:update-progress',
  sendBroadcast: 'codex-status:send-broadcast',
  broadcastMessage: 'codex-status:broadcast-message',
  announcementUpdated: 'codex-status:announcement-updated',
  markAnnouncementRead: 'codex-status:mark-announcement-read',
  acknowledgeAnnouncement: 'codex-status:acknowledge-announcement',
  sendReaction: 'codex-status:send-reaction',
  reaction: 'codex-status:reaction',
  islandUpdated: 'codex-status:island-updated',
  islandReady: 'codex-status:island-ready',
  islandPresentation: 'codex-status:island-presentation',
  islandHidden: 'codex-status:island-hidden',
  islandMove: 'codex-status:island-move',
  islandNudge: 'codex-status:island-nudge',
  islandDragFinished: 'codex-status:island-drag-finished',
  islandViewport: 'codex-status:island-viewport',
  islandInteractive: 'codex-status:island-interactive',
  islandDiagnostic: 'codex-status:island-diagnostic',
  islandOpenTask: 'codex-status:island-open-task',
  islandDismissTask: 'codex-status:island-dismiss-task',
  openDiagLogFolder: 'codex-status:open-diag-log-folder',
  antigravitySidecarStatus: 'codex-status:antigravity-sidecar-status',
  installAntigravitySidecar: 'codex-status:install-antigravity-sidecar'
} as const

const SINGLE_CAPSULE_WINDOW_WIDTH = 160
const SINGLE_ORB_WINDOW_HEIGHT = 96
const CAPSULE_HOVER_SIZE = { width: 120, height: 26 } as const
const CAPSULE_HOVER_GAP = 8
const ANTIGRAVITY_PACKAGED_RESOURCES_PATH = app.isPackaged ? process.resourcesPath : undefined
const MAX_TIMER_DELAY_MS = 2_147_483_647

interface QuotaRefreshOptions {
  forceCredentialCheck?: boolean
  recheckAntigravity?: boolean
  queueIfBusy?: boolean
}

let mainWindow: BrowserWindow | null = null
let capsuleHoverWindow: BrowserWindow | null = null
let capsuleHoverReady = false
let capsuleHoverRequested = false
let capsuleDiagnostics: CapsuleWindowDiagnostics | undefined
let islandWindowDiagnostics: CapsuleWindowDiagnostics | undefined
let panelWindow: BrowserWindow | null = null
let islandWindow: BrowserWindow | null = null
let islandLayout: IslandLayout | undefined
let islandTaskbarPlacement: IslandTaskbarPlacement | undefined
let islandViewport: IslandViewport = { ...DEFAULT_ISLAND_VIEWPORT }
let islandPreviousViewports: IslandViewport[] = []
let islandViewportRevision = 0
let panelRevealPending = false
let tray: Tray | null = null
let refreshTimer: NodeJS.Timeout | undefined
let persistTimer: NodeJS.Timeout | undefined
let settingsUpdateQueue: Promise<void> = Promise.resolve()
let agentSelectionRevision = 0
let refreshPromise: Promise<void> | undefined
let pendingRefreshOptions: QuotaRefreshOptions | undefined
let watchedCodexAuthPath: string | undefined
let watchedAntigravityQuotaPath: string | undefined
let antigravityQuotaExpiryTimer: NodeJS.Timeout | undefined
let capsuleCodexQuota: CapsuleQuotas['codex']
let capsuleGeminiQuota: AntigravityGeminiQuota | undefined
let capsuleGeminiReadRevision = 0
let antigravitySidecarStatus: AntigravitySidecarStatus | undefined
let antigravitySidecarInstallPromise: Promise<AntigravitySidecarStatus> | undefined
let isQuitting = false
let userHidCapsule = false
let currentPanelView: PanelView = 'details'
// 胶囊版本角标跳转设置页时的一次性定位标志:由 bootstrap 或 command 消费后清除
let panelFocusUpdate = false
let panelFocusTarget: PanelFocusTarget | undefined
let currentAnnouncement: AnnouncementState | null = null
let capsuleMinimalRuntime: CapsuleMinimalSession | null = null
// 拖动期间尺寸测量只更新缓存，保留起拖尺寸以维持鼠标锚点。
let capsuleDragSize:
  | {
      width: number
      height: number
      viewMode: WindowPreferences['viewMode']
    }
  | undefined
const capsuleContentSizes: Record<
  AppSettings['capsuleContentMode'],
  Partial<Record<WindowPreferences['viewMode'], { width: number; height: number }>>
> = { single: {}, multi: {} }
let windowKeeper: WindowKeeper | undefined
let codexActivity: CodexActivityService | undefined
let fullscreenMonitor: WindowsFullscreenMonitor | undefined
let islandSyncPromise = Promise.resolve()
let islandPresentationRevision = 0
let islandRendererReady = false
let islandPresentationVisible = false
let fullscreenState: FullscreenState | undefined
let fullscreenAlertUntil = 0
let islandFullscreenSuppressed = false
let fullscreenAlertTimer: NodeJS.Timeout | undefined
let lastIslandAttentionKey: string | undefined
const lanService = new LanService()
let lastTeamAdminAllowed = false
let teamAdminAccessTimer: NodeJS.Timeout | undefined
let teamActivity: TeamActivityService | undefined
let teamActivityFailure: string | undefined
let activityQuitPending = false
let activityQuitReady = false
let persistedState: PersistedState = {
  settings: { ...DEFAULT_SETTINGS },
  window: { ...DEFAULT_WINDOW_PREFERENCES },
  panel: {}
}
let currentSnapshot: UsageSnapshot = createEmptySnapshot()
let currentIslandSnapshot: IslandSnapshot = createEmptyIslandSnapshot()

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (panelWindow && !panelWindow.isDestroyed()) {
      if (panelWindow.isVisible()) panelWindow.focus()
      else openPanelWindow()
      return
    }

    if (mainWindow && !mainWindow.isDestroyed()) {
      showWindow()
    }
  })
}

function createCapsuleWindow(): BrowserWindow {
  const bounds = resolveCapsuleBounds(persistedState.window)

  const window = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon: APP_ICON_PATH } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  capsuleDiagnostics?.stop()
  capsuleDiagnostics = new CapsuleWindowDiagnostics(window, {
    role: 'capsule',
    canRecover: () => !isQuitting && !userHidCapsule
  })

  // 不在 ready-to-show 直接 show:胶囊需等首次有数据后再显示,
  // 避免启动时以最大尺寸空壳先露一帧、数据回来再缩小的"由大变小"闪烁。
  // 显示时机改由渲染层 notifyCapsuleReady(数据就绪)驱动,见 CHANNELS.capsuleReady handler。

  window.on('move', () => {
    const bounds = window.getBounds()
    if (!capsuleMinimalRuntime) {
      persistedState = {
        ...persistedState,
        window: {
          ...persistedState.window,
          x: bounds.x,
          y: bounds.y
        }
      }
      queuePersistState()
    }
    positionCapsuleHoverWindow()
  })
  window.on('resize', positionCapsuleHoverWindow)

  window.on('show', () => {
    refreshTrayMenu()
  })

  window.on('hide', () => {
    finishCapsuleWindowDrag()
    hideCapsuleHoverWindow()
    refreshTrayMenu()
  })

  window.on('close', (event) => {
    if (isQuitting) {
      return
    }

    event.preventDefault()
    window.hide()
  })
  window.on('closed', () => {
    capsuleDragSize = undefined
    capsuleMinimalRuntime = null
  })

  window.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  // 胶囊右键:弹原生菜单(刷新/显示隐藏/详情/设置/退出),不含投送和检查更新
  window.webContents.on('context-menu', (_event, params) => {
    const menu = Menu.buildFromTemplate(buildCapsuleContextMenuTemplate())
    menu.popup({ window, x: params.x, y: params.y })
  })

  loadRenderer(window, 'capsule')

  return window
}

function ensureCapsuleHoverWindow(): BrowserWindow {
  if (capsuleHoverWindow && !capsuleHoverWindow.isDestroyed()) return capsuleHoverWindow
  const window = new BrowserWindow({
    width: CAPSULE_HOVER_SIZE.width,
    height: CAPSULE_HOVER_SIZE.height,
    parent: mainWindow ?? undefined,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    focusable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })
  // 纯展示窗口无需鼠标转发，避免 Windows 全局鼠标钩子常驻。
  window.setIgnoreMouseEvents(true)
  window.on('closed', () => {
    capsuleHoverWindow = null
    capsuleHoverReady = false
  })
  window.webContents.on('render-process-gone', () => window.destroy())
  capsuleHoverWindow = window
  loadRenderer(window, 'hover')
  return window
}

function hideCapsuleHoverWindow(): void {
  capsuleHoverRequested = false
  if (!capsuleHoverWindow || capsuleHoverWindow.isDestroyed()) return
  capsuleHoverWindow.hide()
  capsuleHoverWindow.webContents.setBackgroundThrottling(true)
}

function positionCapsuleHoverWindow(): void {
  if (!mainWindow || !capsuleHoverWindow || capsuleHoverWindow.isDestroyed()) return
  const capsule = mainWindow.getBounds()
  const workArea = getTargetWorkArea(capsule.x + capsule.width / 2, capsule.y + capsule.height / 2)
  const right = workArea.x + workArea.width
  const bottom = workArea.y + workArea.height
  const { width, height } = CAPSULE_HOVER_SIZE
  const orb = persistedState.window.viewMode === 'orb'
  const preferredX = orb
    ? capsule.x + capsule.width + CAPSULE_HOVER_GAP + width <= right
      ? capsule.x + capsule.width + CAPSULE_HOVER_GAP
      : capsule.x - width - CAPSULE_HOVER_GAP
    : capsule.x + (capsule.width - width) / 2
  const preferredY = orb
    ? capsule.y + (capsule.height - height) / 2
    : capsule.y + capsule.height + CAPSULE_HOVER_GAP + height <= bottom
      ? capsule.y + capsule.height + CAPSULE_HOVER_GAP
      : capsule.y - height - CAPSULE_HOVER_GAP
  capsuleHoverWindow.setBounds({
    x: Math.round(clamp(preferredX, workArea.x, right - width)),
    y: Math.round(clamp(preferredY, workArea.y, bottom - height)),
    width,
    height
  })
}

function showCapsuleHoverWindow(): void {
  if (
    !capsuleHoverRequested ||
    !capsuleHoverReady ||
    !mainWindow?.isVisible() ||
    !capsuleHoverWindow ||
    capsuleHoverWindow.isDestroyed()
  )
    return
  positionCapsuleHoverWindow()
  capsuleHoverWindow.webContents.setBackgroundThrottling(false)
  capsuleHoverWindow.showInactive()
}

function createPanelWindow(): BrowserWindow {
  const window = new BrowserWindow({
    ...resolvePanelBounds(persistedState.panel.x, persistedState.panel.y),
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    thickFrame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon: APP_ICON_PATH } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false
    }
  })

  // 首次创建不在此 show:窗口 show 交给渲染层 bootstrap 完成后的 panel-ready IPC,
  // 否则 ready-to-show(Chromium 首屏可画)早于 React 挂载,会先闪一个空透明窗,
  // 等 bootstrap resolve 真正内容挂载后再"重开"一次——视觉上像弹了两遍
  subscribePanelVisibility(window)
  window.on('move', () => {
    const bounds = window.getBounds()
    persistedState = {
      ...persistedState,
      panel: {
        x: bounds.x,
        y: bounds.y
      }
    }
    queuePersistState()
  })

  window.on('close', (event) => {
    if (isQuitting) {
      return
    }

    event.preventDefault()
    panelRevealPending = false
    window.hide()
    window.setOpacity(1)
    window.webContents.setBackgroundThrottling(true)
  })

  window.on('closed', () => {
    panelRevealPending = false
    panelWindow = null
  })

  window.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
    return { action: 'deny' }
  })

  loadRenderer(window, 'panel')

  return window
}

function ensureIslandWindow(): BrowserWindow {
  if (islandWindow && !islandWindow.isDestroyed()) return islandWindow
  islandRendererReady = false
  islandPresentationVisible = false
  islandViewport = { ...DEFAULT_ISLAND_VIEWPORT }
  islandPreviousViewports = []
  islandViewportRevision = 0
  const window = createIslandWindow({
    preloadPath: join(__dirname, '../preload/index.js'),
    placement: getIslandPlacement(),
    loadRenderer: (target) => loadRenderer(target, 'island')
  })
  islandWindowDiagnostics?.stop()
  islandWindowDiagnostics = new CapsuleWindowDiagnostics(window, {
    role: 'island',
    getTaskbarAnchor: () =>
      persistedState.settings.island.displayMode === 'taskbar' && islandTaskbarPlacement
        ? islandLayout?.compact
        : undefined,
    shouldObserveTaskbar: () => persistedState.settings.island.displayMode === 'taskbar',
    onTaskbarGeometry: handleIslandTaskbarGeometry,
    canRecover: () =>
      !isQuitting && islandRendererReady && islandPresentationVisible && shouldShowIsland()
  })
  window.on('closed', () => handleIslandWindowClosed(window))
  window.webContents.on('render-process-gone', () => {
    islandRendererReady = false
    islandPresentationVisible = false
    window.setIgnoreMouseEvents(true)
    islandDiagnostics.record('native', { reason: 'renderer-gone', ignore: true, forward: false })
    window.hide()
    logDiag('island renderer gone: forward released and hidden')
  })
  islandWindow = window
  refreshIslandPosition()
  return window
}

function handleIslandWindowClosed(window: BrowserWindow): void {
  if (islandWindow !== window) return
  islandWindow = null
  islandRendererReady = false
  islandPresentationVisible = false
  islandDiagnostics.record('window', { reason: 'closed' })
  if (!isQuitting && persistedState.settings.island.enabled)
    queueMicrotask(() => syncIslandWindowVisibility('native-window-closed'))
}

function refreshIslandPosition(persistCorrection = true): void {
  if (!islandWindow || islandWindow.isDestroyed()) return
  const placement = getIslandPlacement()
  if (placement.displayMode === 'taskbar' && !placement.taskbar) return
  islandLayout = positionIslandWindow(islandWindow, placement)
  if (placement.displayMode !== 'taskbar' || !placement.taskbar) return
  const next = islandLayout.bounds.x + islandLayout.compact.x - placement.taskbar.bounds.x
  if (next === persistedState.taskbarOffsetX) return
  persistedState = { ...persistedState, taskbarOffsetX: next }
  if (persistCorrection) queuePersistState()
}

function getIslandPlacement(): IslandWindowPlacement {
  return {
    displayMode: persistedState.settings.island.displayMode,
    taskbar: islandTaskbarPlacement,
    taskbarOffsetX: persistedState.taskbarOffsetX,
    viewport: islandViewport,
    previousViewports: islandPreviousViewports
  }
}

function canMoveTaskbarIsland(): boolean {
  return (
    persistedState.settings.island.enabled &&
    persistedState.settings.island.displayMode === 'taskbar' &&
    islandPresentationVisible &&
    islandLayout?.displayMode === 'taskbar' &&
    islandViewport.mode === 'compact' &&
    islandTaskbarPlacement !== undefined
  )
}

function handleIslandTaskbarGeometry(geometry: WindowsTaskbarGeometry | undefined): void {
  const ready =
    geometry?.visible &&
    (geometry.notificationArea !== undefined || persistedState.taskbarOffsetX !== undefined)
  const next =
    ready && geometry
      ? {
          bounds: screen.screenToDipRect(null, geometry.bounds),
          notificationArea: geometry.notificationArea
            ? screen.screenToDipRect(null, geometry.notificationArea)
            : undefined,
          dark: geometry.dark
        }
      : undefined
  if (JSON.stringify(next) === JSON.stringify(islandTaskbarPlacement)) return
  islandTaskbarPlacement = next
  if (persistedState.settings.island.displayMode !== 'taskbar' || isQuitting) return
  refreshIslandPosition()
  islandWindowDiagnostics?.refresh()
  syncIslandWindowVisibility('taskbar-geometry')
  broadcastIslandSnapshot()
}

function loadRenderer(window: BrowserWindow, role: RendererWindowRole): void {
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    const url = new URL(process.env['ELECTRON_RENDERER_URL'])
    url.searchParams.set('window', role)
    window.loadURL(url.toString())
    return
  }

  window.loadFile(join(__dirname, '../renderer/index.html'), {
    query: {
      window: role
    }
  })
}

if (hasSingleInstanceLock) {
  app.whenReady().then(async () => {
    const loadedState = await loadPersistedState()
    electronApp.setAppUserModelId('com.openai.codexstatus')

    persistedState = {
      ...loadedState,
      settings: syncLaunchAtLoginPreference(loadedState.settings)
    }
    if (!persistedState.peerId) {
      persistedState.peerId = randomUUID()
      queuePersistState()
    }
    currentSnapshot = { ...createEmptySnapshot(), agentId: persistedState.settings.agentId }
    windowKeeper = new WindowKeeper({
      enabled: persistedState.settings.autoKeep5hWindow,
      startTime: persistedState.settings.autoKeep5hWindowStartTime,
      persisted: persistedState.windowKeeper,
      onRefresh: async () => {
        const previousGeneratedAt = currentSnapshot.generatedAt
        await refreshStatus({ forceCredentialCheck: true })
        // 刷新失败时界面会保留旧快照，不能把它当作第二次窗口稳定性证据。
        if (currentSnapshot.generatedAt === previousGeneratedAt) {
          throw new Error('Quota refresh did not return a fresh snapshot')
        }
        return currentSnapshot
      },
      onStatusChange: applyWindowKeeperStatus,
      onPersistenceChange: persistWindowKeeperState
    })
    currentSnapshot = {
      ...currentSnapshot,
      windowKeeper: windowKeeper.getStatus()
    }

    if (persistedState.settings.launchAtLogin !== loadedState.settings.launchAtLogin) {
      queuePersistState()
    }
    await initializeTeamActivity()

    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    if (process.platform === 'darwin' && app.dock) {
      app.dock.hide()
    }

    registerIpcHandlers()
    // 诊断日志:周期性汇总性能计数,写入 userData/diag/diag.log(测试版保留)
    setDiagDirectory(app.getPath('userData'))
    islandDiagnostics.setEnabled(resolveDiagEnabled())
    startPerfReport()
    logDiag(`app ready version=${app.getVersion()} platform=${process.platform}`)
    // autoUpdater 初始化并注册进度转发:把更新事件推给渲染层
    setUpdaterProgressListener((payload) => {
      sendToRenderers(CHANNELS.updateProgress, payload)
    })
    initAutoUpdater()
    // 启动后自动检查更新 + 后续定时检查(每2小时)
    if (app.isPackaged) {
      let updateCheckTimer: NodeJS.Timeout | undefined
      const doCheck = async (): Promise<void> => {
        const result = await checkForUpdates()
        if (result.available && result.version) {
          sendToRenderers(CHANNELS.updateProgress, {
            stage: 'available',
            version: result.version
          })
          // 已获知新版本,停止后续定时检查,等用户点击下载
          if (updateCheckTimer) {
            clearInterval(updateCheckTimer)
            updateCheckTimer = undefined
          }
        }
      }
      setTimeout(() => void doCheck(), 5000)
      updateCheckTimer = setInterval(() => void doCheck(), 2 * 60 * 60 * 1000)
    }
    mainWindow = createCapsuleWindow()
    queueSyncIslandService()
    createTray()
    watchCodexAuthFile()
    syncAntigravityQuotaWatcher()
    syncLanService()
    teamAdminAccessTimer = setInterval(refreshTeamAdminAccess, TEAM_ADMIN_DEVICE_CHECK_MS)
    teamAdminAccessTimer.unref()
    void refreshStatus()

    // models.dev 价格后台同步:注入花费计算,拉取失败自动回落内置价格表
    setRateLookup(getPricingRate)
    void fetchModelsDevRates()

    app.on('activate', function () {
      if (mainWindow === null) {
        mainWindow = createCapsuleWindow()
        refreshTrayMenu()
        return
      }

      showWindow()
    })

    // 系统从睡眠/锁屏恢复时，重新显示胶囊窗口（除非用户主动隐藏）
    powerMonitor.on('resume', () => {
      handleActivitySystemEvent('resume')
      expireCurrentAntigravityQuota()
      lanService.expireGeminiQuotas()
      if (!userHidCapsule) showWindow()
    })
    powerMonitor.on('unlock-screen', () => {
      handleActivitySystemEvent('unlock')
      if (!userHidCapsule) showWindow()
    })
    powerMonitor.on('lock-screen', () => handleActivitySystemEvent('lock'))
    powerMonitor.on('suspend', () => handleActivitySystemEvent('suspend'))

    // 显示器配置变更（拔插显示器/RDP/分辨率变化）时，修正窗口位置防止掉出屏幕
    screen.on('display-metrics-changed', () => {
      handleCapsuleDisplayChange()
      if (islandWindow && !islandWindow.isDestroyed()) {
        refreshIslandPosition()
        syncIslandWindowVisibility('display-metrics')
      }
    })
    screen.on('display-added', () => {
      if (capsuleMinimalRuntime) applyCapsuleRuntimeBounds({ refresh: true })
      if (islandWindow && !islandWindow.isDestroyed()) {
        refreshIslandPosition()
        syncIslandWindowVisibility('display-added')
      }
    })
    screen.on('display-removed', () => {
      handleCapsuleDisplayChange()
      if (islandWindow && !islandWindow.isDestroyed()) {
        refreshIslandPosition()
        syncIslandWindowVisibility('display-removed')
      }
    })
  })
}

app.on('window-all-closed', () => {
  return
})

app.on('before-quit', (event) => {
  isQuitting = true
  if (islandWindow) stopIslandPointerTracking(islandWindow)
  if (teamAdminAccessTimer) clearInterval(teamAdminAccessTimer)
  teamAdminAccessTimer = undefined
  if (teamActivity && !activityQuitReady) {
    event.preventDefault()
    if (activityQuitPending) return
    activityQuitPending = true
    lanService.stop()
    void teamActivity
      .stop()
      .catch((error: unknown) => logDiag(`activity stop failed ${formatDiagError(error)}`))
      .finally(() => {
        activityQuitReady = true
        app.quit()
      })
    return
  }
  capsuleDiagnostics?.stop()
  islandWindowDiagnostics?.stop()
  clearRefreshTimer()
  clearCodexAuthWatcher()
  clearAntigravityQuotaWatcher()
  clearAntigravityQuotaExpiryTimer()
  windowKeeper?.stop()
  void codexActivity?.stop()
  fullscreenMonitor?.stop()
  if (fullscreenAlertTimer) clearTimeout(fullscreenAlertTimer)
  lanService.stop()
})

function registerIpcHandlers(): void {
  const networkEgress = createNetworkEgressService({
    fetch: (url, options) => net.fetch(url, options)
  })
  ipcMain.handle(CHANNELS.networkEgress, (event, locale: unknown, force: unknown = false) => {
    if (event.sender.id !== panelWindow?.webContents.id) throw new Error('仅详情面板可查询网络出口')
    if ((locale !== 'zh-CN' && locale !== 'en-US') || typeof force !== 'boolean') {
      throw new Error('网络出口查询参数无效')
    }
    return networkEgress.get(locale, force)
  })
  const retentionDirectory = join(app.getPath('userData'), 'usage-history')
  configureUsageRetention(retentionDirectory)
  registerSessionCleaner({
    canOpen: (senderId) => senderId === panelWindow?.webContents.id,
    activeThreadIds: () => codexActivity?.getSnapshot().tasks.map((task) => task.threadId) ?? [],
    retentionDirectory
  })
  ipcMain.handle(ACTIVITY_CHANNELS.panelVisibility, (event) =>
    getPanelVisibility(panelWindow, event.sender.id)
  )
  ipcMain.handle(ACTIVITY_CHANNELS.board, (event, date: unknown) => {
    requireActivityPanel(event)
    if (!teamActivity) throw new Error(teamActivityFailure ?? '活动服务尚未就绪')
    if (typeof date !== 'string') throw new Error('活动统计日期无效')
    return teamActivity.getBoard(date)
  })
  ipcMain.handle(ACTIVITY_CHANNELS.calendarRefresh, async (event) => {
    requireActivityPanel(event)
    if (!teamActivity) throw new Error(teamActivityFailure ?? '活动服务尚未就绪')
    return teamActivity.refreshCalendar()
  })
  ipcMain.handle(CHANNELS.bootstrap, async (event) => {
    const role = resolveRendererRole(event.sender.id)
    return {
      settings: persistedState.settings,
      teamAdminAllowed: isTeamAdmin(persistedState.settings.teamGroup),
      window: persistedState.window,
      panel: persistedState.panel,
      snapshot: role === 'capsule' ? getCapsuleSnapshot() : currentSnapshot,
      role,
      panelView: currentPanelView,
      focusUpdate: role === 'panel' ? consumeFocusUpdate() : false,
      focusTarget: role === 'panel' ? consumeFocusTarget() : undefined,
      announcement: currentAnnouncement,
      island: createIslandRendererSnapshot(),
      islandDiagnostics: role === 'island' && resolveDiagEnabled(),
      islandLayout: role === 'island' ? islandLayout : undefined,
      version: app.getVersion()
    }
  })

  ipcMain.handle(CHANNELS.refresh, async (event) => {
    if (canRefreshStatus()) await refreshStatus({ recheckAntigravity: true })
    return resolveRendererRole(event.sender.id) === 'capsule'
      ? getCapsuleSnapshot()
      : currentSnapshot
  })

  ipcMain.handle(CHANNELS.updateSettings, (event, patch: Partial<AppSettings>) =>
    queueSettingsUpdate(async () => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch))
        throw new Error('设置格式无效')
      if (patch.teamGroup !== undefined && !parseTeamIdentity(patch.teamGroup).valid)
        throw new Error('管理员口令GM之前必须包含团队口令')
      if (patch.activityEnabled !== undefined) {
        requireActivityPanel(event, false)
        if (typeof patch.activityEnabled !== 'boolean') throw new Error('采集开关无效')
        if (
          patch.activityEnabled &&
          !parseTeamIdentity(patch.teamGroup ?? persistedState.settings.teamGroup).group
        )
          throw new Error('请先加入团队，再启用活动统计')
      }
      if (patch.activityIdleThresholdMinutes !== undefined) {
        requireActivityPanel(event)
        const minutes = patch.activityIdleThresholdMinutes
        if (
          !Number.isInteger(minutes) ||
          minutes < MIN_IDLE_THRESHOLD_MINUTES ||
          minutes > MAX_IDLE_THRESHOLD_MINUTES
        )
          throw new Error('空闲阈值须为1至60的整数分钟')
      }
      const previousSettings = persistedState.settings
      const previousTeamGroup = persistedState.settings.teamGroup
      const previousTeamNickname = persistedState.settings.teamNickname
      const previousAgentId = persistedState.settings.agentId
      const previousActivityEnabled = persistedState.settings.activityEnabled
      const nextSettings = syncLaunchAtLoginPreference({
        ...persistedState.settings,
        ...patch
      })
      const agentIdChanged = nextSettings.agentId !== previousAgentId
      const contentModeChanged =
        patch.capsuleContentMode !== undefined &&
        nextSettings.capsuleContentMode !== previousSettings.capsuleContentMode
      const includeAntigravity = shouldWarmAntigravityUsage(nextSettings)
      const antigravityDemandChanged =
        includeAntigravity !== shouldWarmAntigravityUsage(previousSettings)

      persistedState = {
        ...persistedState,
        settings: nextSettings
      }

      if (patch.activityEnabled !== undefined || patch.activityIdleThresholdMinutes !== undefined) {
        try {
          await savePersistedState(persistedState)
        } catch (error) {
          persistedState = { ...persistedState, settings: previousSettings }
          queuePersistState()
          throw error
        }
      } else {
        queuePersistState()
      }
      if (agentIdChanged || antigravityDemandChanged) {
        expireUsageCache({ releaseAntigravity: !includeAntigravity })
      }
      if (agentIdChanged || contentModeChanged) agentSelectionRevision += 1
      if (contentModeChanged) {
        capsuleCodexQuota = undefined
        capsuleGeminiQuota = undefined
        syncAntigravityQuotaExpiryTimer()
        syncCapsuleWindowBounds()
      }
      if (agentIdChanged) {
        const agentId = nextSettings.agentId
        const nextSnapshot =
          agentId === 'codex' || agentId === 'antigravity'
            ? { ...createEmptySnapshot(), agentId }
            : createApiModeSnapshot(agentId)
        setCurrentSnapshot({ ...nextSnapshot, teamPeers: buildTeamPeers(nextSnapshot) })
        broadcastSnapshot()
      } else if (contentModeChanged) {
        sendCapsuleSnapshot()
      }
      windowKeeper?.setEnabled(
        nextSettings.autoKeep5hWindow,
        nextSettings.autoKeep5hWindowStartTime
      )
      syncRefreshTimer()
      refreshTrayMenu()
      broadcastPreferences()
      if (nextSettings.island.enabled !== previousSettings.island.enabled) {
        queueSyncIslandService()
      } else if (patch.island !== undefined) {
        islandViewport = { ...DEFAULT_ISLAND_VIEWPORT }
        islandPreviousViewports = []
        refreshIslandPosition()
        islandWindowDiagnostics?.refresh()
        setIslandPresentation(shouldShowIsland(), true, 'display-mode-setting')
        broadcastIslandSnapshot()
      }

      // 仅实际团队身份/采集能力变化重启连接，主题和阈值变化不重启LAN。
      if (
        nextSettings.teamGroup !== previousTeamGroup ||
        nextSettings.teamNickname !== previousTeamNickname ||
        nextSettings.activityEnabled !== previousActivityEnabled
      ) {
        syncLanService()
      } else {
        syncTeamActivity()
      }

      if (!agentIdChanged && antigravityDemandChanged) {
        if (includeAntigravity) {
          // 手动刷新模式入组时也要补齐排行榜的本机用量。
          void warmAllAgentUsageTotals({ includeAntigravity: true })
            .then((totals) => {
              if (totals && shouldWarmAntigravityUsage(persistedState.settings))
                syncTeamUsageTotals()
            })
            .catch((error: unknown) => logDiag('team usage warmup error=' + formatDiagError(error)))
        } else {
          syncTeamUsageTotals()
        }
      }

      if (agentIdChanged || contentModeChanged) {
        syncAntigravityQuotaWatcher()
        if (
          agentIdChanged &&
          (previousAgentId === 'antigravity' || nextSettings.agentId === 'antigravity')
        ) {
          lanService.broadcastSnapshot()
        }
        void refreshStatus(agentIdChanged ? { forceCredentialCheck: true } : { queueIfBusy: true })
      } else if (
        patch.island === undefined &&
        persistedState.settings.refreshMode === 'auto' &&
        canRefreshStatus()
      ) {
        void refreshStatus()
      }

      return createPreferencesPayload()
    })
  )

  ipcMain.handle(CHANNELS.closePanel, async () => {
    if (!panelWindow || panelWindow.isDestroyed()) {
      return
    }
    panelRevealPending = false
    panelWindow.hide()
    panelWindow.setOpacity(1)
    panelWindow.webContents.setBackgroundThrottling(true)
  })

  ipcMain.handle(CHANNELS.moveCapsuleWindow, async (_, payload: CapsuleDragMovePayload) => {
    return moveCapsuleWindow(payload)
  })

  ipcMain.handle(CHANNELS.finishCapsuleWindowDrag, async () => {
    return finishCapsuleWindowDrag()
  })

  // 面板内链接跳转:仅放行 http/https,用系统默认浏览器打开(Electron 标准做法,不在面板内嵌网页)
  ipcMain.handle(CHANNELS.openExternal, async (_, url: string) => {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return
      }
      await shell.openExternal(url)
    } catch {
      // 非法 URL 静默丢弃,不打断前端
    }
  })

  // 渲染层 bootstrap 完成、真正内容挂载后通知主进程显示窗口,
  // 避免 ready-to-show 早于 React 挂载导致空窗闪烁
  ipcMain.handle(CHANNELS.panelReady, async () => {
    if (!panelRevealPending || !panelWindow || panelWindow.isDestroyed()) {
      return
    }
    if (!panelWindow.isVisible()) {
      panelWindow.show()
    }
    panelWindow.setOpacity(1)
    // panel 可见期间保持绘制:透明窗口在失焦 + 后台节流下会停止重绘,
    // 原生表面仍拦截鼠标,表现为"界面消失但下面点不动"。hide() 后再恢复节流。
    panelWindow.webContents.setBackgroundThrottling(false)
    panelWindow.focus()
    panelRevealPending = false
  })

  // 胶囊显示时机:渲染层确认有数据(generatedAt 存在)并完成一帧绘制后通知,
  // 此时窗口尺寸已是最终值,避免空壳先露再缩小的闪烁
  ipcMain.handle(CHANNELS.capsuleReady, async () => {
    if (!mainWindow || mainWindow.isDestroyed() || userHidCapsule) {
      return
    }
    if (!hasCapsuleData(getCapsuleSnapshot())) {
      return
    }
    if (!mainWindow.isVisible()) {
      showWindow()
    }
  })
  ipcMain.handle(CHANNELS.capsuleHoverVisible, async (event, visible: boolean) => {
    if (event.sender.id !== mainWindow?.webContents.id) return
    capsuleHoverRequested = visible === true
    if (!capsuleHoverRequested) {
      hideCapsuleHoverWindow()
      return
    }
    ensureCapsuleHoverWindow()
    showCapsuleHoverWindow()
  })
  ipcMain.handle(CHANNELS.capsuleHoverReady, async (event) => {
    if (event.sender.id !== capsuleHoverWindow?.webContents.id) return
    capsuleHoverReady = true
    showCapsuleHoverWindow()
  })

  // 普通点击沿用显隐切换;提醒跳转用 forceOpen 保证 panel 显示、聚焦并定位目标区域
  ipcMain.handle(CHANNELS.showPanel, async (_, rawView: unknown, rawOptions?: unknown) => {
    hideCapsuleHoverWindow()
    if (!isPanelView(rawView)) {
      return
    }
    const options = normalizeShowPanelOptions(rawOptions)
    if (options.focusUpdate) {
      panelFocusUpdate = true
    }
    panelFocusTarget = options.focusTarget
    if (
      !options.forceOpen &&
      panelWindow &&
      !panelWindow.isDestroyed() &&
      panelWindow.isVisible()
    ) {
      panelRevealPending = false
      panelWindow.hide()
      panelWindow.setOpacity(1)
      panelWindow.webContents.setBackgroundThrottling(true)
      return
    }
    openPanelWindow(rawView)
  })

  // 手动检查更新:dev 环境返回 available=false,打包后查 GitHub Releases
  ipcMain.handle(CHANNELS.checkUpdate, async () => {
    return checkForUpdates()
  })

  // 按需拉取 1/7/30 天 token 用量统计(独立 IPC,不进快照广播)
  ipcMain.handle(CHANNELS.tokenUsage, async (_event, window: UsageWindow) => {
    const usage = await getTokenUsage(persistedState.settings.agentId, window)
    syncTeamUsageTotals()
    return usage
  })

  // 自定义起止时间区间内的 token 用量统计(本地扫描,边界精确到毫秒,上限 30 天)
  ipcMain.handle(CHANNELS.tokenUsageRange, async (_event, startMs: number, endMs: number) => {
    const usage = await getTokenUsageRange(persistedState.settings.agentId, startMs, endMs)
    syncTeamUsageTotals()
    return usage
  })

  // 按需拉取 1/7/30 天真实账单花费(仅 API Key 模式;不可用返回 available:false)
  ipcMain.handle(CHANNELS.spendUsage, async (_event, window: UsageWindow) => {
    return getSpendUsage(window)
  })

  // 测量可能晚于贴边、切换内容或收球，只应用仍属于当前展开视图的尺寸。
  ipcMain.handle(CHANNELS.setCapsuleSize, async (event, size: CapsuleContentSize) => {
    if (
      !mainWindow ||
      event.sender.id !== mainWindow.webContents.id ||
      !Number.isFinite(size?.width) ||
      !Number.isFinite(size?.height)
    )
      return
    // 旧版单 Agent API 胶囊只上报宽高，新版测量须与当前方向、内容模式吻合。
    const mode = persistedState.settings.capsuleContentMode
    const view = persistedState.window.viewMode
    const legacy = size.viewMode === undefined && size.contentMode === undefined
    if (legacy ? mode !== 'single' : size.viewMode !== view || size.contentMode !== mode) return
    if (mode === 'single' && currentSnapshot.authMode !== 'api') return
    const measured = {
      width: Math.round(clamp(size.width, 40, 480)),
      height: Math.round(clamp(size.height, 28, 320))
    }
    capsuleContentSizes[mode][view] = measured
    const bounds = mainWindow.getBounds()
    if (bounds.width !== measured.width || bounds.height !== measured.height)
      syncCapsuleWindowBounds()
  })

  ipcMain.handle(CHANNELS.setCapsuleMinimal, async (_event, payload: CapsuleMinimalPayload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return undefined
    if (payload?.enabled === true) {
      const anchorSize = Math.round(
        clamp(
          getFiniteNumber(payload.anchorSize, CAPSULE_MINIMAL_WINDOW_SIZE.width),
          24,
          CAPSULE_MINIMAL_MAX_SIZE
        )
      )
      const size = {
        width: Math.round(
          clamp(
            getFiniteNumber(payload.size?.width, CAPSULE_MINIMAL_WINDOW_SIZE.width),
            24,
            CAPSULE_MINIMAL_MAX_SIZE
          )
        ),
        height: Math.round(
          clamp(
            getFiniteNumber(payload.size?.height, CAPSULE_MINIMAL_WINDOW_SIZE.height),
            24,
            CAPSULE_MINIMAL_MAX_SIZE
          )
        )
      }
      const current = mainWindow.getBounds()
      capsuleMinimalRuntime = {
        ...capsuleMinimalRuntime,
        ...size,
        centerX: capsuleMinimalRuntime?.centerX ?? current.x + current.width / 2,
        centerY: capsuleMinimalRuntime?.centerY ?? current.y + current.height / 2,
        anchorSize: Math.max(capsuleMinimalRuntime?.anchorSize ?? 0, anchorSize)
      }
      return applyCapsuleRuntimeBounds({
        fixed:
          process.platform === 'win32' &&
          (payload.anchorSize !== undefined || !!capsuleMinimalRuntime.drawing)
      })
    }
    if (capsuleMinimalRuntime?.drawing) mainWindow.setShape([])
    capsuleMinimalRuntime = null
    return applyCapsuleRuntimeBounds()
  })

  // 发送局域网广播消息:校验失败返回原因(渲染层据此区分提示);成功后回显给自己
  ipcMain.handle(CHANNELS.sendBroadcast, async (_event, text: unknown) => {
    if (typeof text !== 'string') {
      return { ok: false, reason: 'too-long' }
    }
    if (text.startsWith(ANNOUNCEMENT_PREFIX) && parseAnnouncementText(text) === undefined) {
      return { ok: false, reason: 'too-long' }
    }
    const result = lanService.broadcastMessage(text)
    if (result.ok) {
      handleBroadcastMessage(result.message)
    }
    return result
  })

  ipcMain.handle(CHANNELS.markAnnouncementRead, async (event, id: unknown) => {
    if (
      resolveRendererRole(event.sender.id) !== 'panel' ||
      typeof id !== 'string' ||
      !panelWindow?.isVisible() ||
      !panelWindow.isFocused()
    ) {
      return
    }
    markCurrentAnnouncementRead(id)
  })

  ipcMain.handle(CHANNELS.acknowledgeAnnouncement, async (event, id: unknown) => {
    if (
      resolveRendererRole(event.sender.id) !== 'panel' ||
      typeof id !== 'string' ||
      !currentAnnouncement
    ) {
      return
    }
    const nextAnnouncement = acknowledgeAnnouncement(currentAnnouncement, id)
    if (nextAnnouncement !== currentAnnouncement) {
      currentAnnouncement = nextAnnouncement
      broadcastAnnouncement()
    }
  })

  // 给某成员点赞/取消:校验 targetPeerId 与 action 后广播,成功回显给自己(所有端各自聚合)
  ipcMain.handle(CHANNELS.sendReaction, async (_event, targetPeerId: unknown, action: unknown) => {
    if (typeof targetPeerId !== 'string' || (action !== 'add' && action !== 'remove')) {
      return { ok: false, reason: 'not-in-team' }
    }
    const result = lanService.broadcastReaction(targetPeerId, action)
    if (result.ok) {
      sendToRenderers(CHANNELS.reaction, result.reaction)
    }
    return result
  })

  ipcMain.handle(CHANNELS.islandReady, async (event) => {
    if (event.sender.id !== islandWindow?.webContents.id) return
    islandRendererReady = true
    islandViewport = { ...DEFAULT_ISLAND_VIEWPORT }
    islandPreviousViewports = []
    islandViewportRevision = 0
    refreshIslandPosition()
    if (resolveDiagEnabled()) {
      logDiag(
        `island environment ${JSON.stringify({
          protocol: 1,
          version: app.getVersion(),
          platform: process.platform,
          electron: process.versions.electron,
          webContents: event.sender.id,
          bounds: islandWindow.getBounds(),
          scaleFactor: getIslandDisplay().scaleFactor
        })}`
      )
    }
    setIslandPresentation(shouldShowIsland(), true, 'renderer-ready')
  })

  ipcMain.on(CHANNELS.islandDiagnostic, (event, payload: unknown) => {
    receiveIslandDiagnostics(event.sender.id, islandWindow?.webContents.id, payload)
  })

  ipcMain.handle(CHANNELS.islandMove, (event, offset: unknown) => {
    if (event.sender.id !== islandWindow?.webContents.id || !islandPresentationVisible) return
    if (!canMoveTaskbarIsland()) return
    if (!offset || typeof offset !== 'object') return
    const point = offset as { x: number; y: number }
    if (![point.x, point.y].every(Number.isFinite)) return
    if (
      !islandLayout ||
      point.x < 0 ||
      point.y < 0 ||
      point.x > islandLayout.compact.width ||
      point.y > islandLayout.compact.height
    )
      return
    const cursor = screen.getCursorScreenPoint()
    persistedState = {
      ...persistedState,
      taskbarOffsetX: cursor.x - point.x - islandTaskbarPlacement!.bounds.x
    }
    refreshIslandPosition(false)
  })

  ipcMain.handle(CHANNELS.islandDragFinished, (event) => {
    if (event.sender.id !== islandWindow?.webContents.id || !canMoveTaskbarIsland()) return
    queuePersistState()
    syncIslandWindowVisibility('drag-finished')
    broadcastIslandSnapshot()
  })

  ipcMain.handle(CHANNELS.islandViewport, (event, value: unknown) => {
    if (event.sender.id !== islandWindow?.webContents.id || !islandPresentationVisible) return
    const request = normalizeIslandViewportRequest(value)
    if (!request || request.displayMode !== persistedState.settings.island.displayMode) return
    if (
      !persistedState.settings.island.enabled ||
      request.presentationRevision !== islandPresentationRevision
    )
      return
    if (request.revision < islandViewportRevision) return
    if (request.phase === 'settle' && request.revision !== islandViewportRevision) return
    if (
      request.phase === 'settle' &&
      (request.mode !== islandViewport.mode ||
        request.expandedHeight !== islandViewport.expandedHeight ||
        request.hasSatellite !== islandViewport.hasSatellite)
    )
      return
    // settle 前 DOM 可能仍在任一旧状态，连续 prepare 不能提前裁掉旧内容。
    if (request.phase === 'settle') islandPreviousViewports = []
    else if (
      !islandPreviousViewports.some(
        (state) =>
          state.mode === islandViewport.mode &&
          state.expandedHeight === islandViewport.expandedHeight &&
          state.hasSatellite === islandViewport.hasSatellite
      )
    ) {
      islandPreviousViewports.push(islandViewport)
    }
    islandViewportRevision = request.revision
    islandViewport = {
      mode: request.mode,
      expandedHeight: request.expandedHeight,
      hasSatellite: request.hasSatellite
    }
    refreshIslandPosition(false)
    islandWindowDiagnostics?.refresh()
    if (!islandLayout || !islandWindow || islandWindow.isDestroyed()) return
    const origin = islandWindow.getContentBounds()
    const cursor = screen.getCursorScreenPoint()
    return { layout: islandLayout, pointer: { x: cursor.x - origin.x, y: cursor.y - origin.y } }
  })

  ipcMain.handle(CHANNELS.islandNudge, (event, direction: unknown) => {
    if (event.sender.id !== islandWindow?.webContents.id || !islandPresentationVisible) return
    if (!canMoveTaskbarIsland()) return
    if (!islandLayout || !direction || typeof direction !== 'object') return
    const step = direction as { x: number; y: number }
    if (!Number.isInteger(step.x) || Math.abs(step.x) !== 1 || step.y !== 0) return
    persistedState = {
      ...persistedState,
      taskbarOffsetX:
        islandLayout.bounds.x +
        islandLayout.compact.x -
        islandTaskbarPlacement!.bounds.x +
        step.x * ISLAND_NUDGE_STEP
    }
    refreshIslandPosition(false)
  })

  ipcMain.handle(CHANNELS.islandHidden, async (event, revision: unknown) => {
    if (event.sender.id !== islandWindow?.webContents.id || typeof revision !== 'number') return
    const accepted = revision === islandPresentationRevision && !islandPresentationVisible
    islandDiagnostics.record('hidden-ack', {
      revision,
      accepted,
      reason: accepted ? 'accepted' : 'stale-or-visible',
      visible: islandPresentationVisible
    })
    if (!accepted) return
    islandWindow.webContents.setBackgroundThrottling(true)
    // 隐藏后解除鼠标转发:Windows 上 forward:true 挂全局 WH_MOUSE_LL 钩子,
    // 不释放会在主进程忙碌时放大成全系统输入延迟(灵动岛隐藏期间本就无交互)
    islandWindow.setIgnoreMouseEvents(true)
    islandDiagnostics.record('native', {
      reason: 'hidden-ack',
      revision,
      ignore: true,
      forward: false
    })
    islandWindow.hide()
    islandViewport = { ...DEFAULT_ISLAND_VIEWPORT }
    islandPreviousViewports = []
    refreshIslandPosition(false)
    logDiag(`island hidden revision=${revision} forward released`)
  })

  ipcMain.handle(
    CHANNELS.islandInteractive,
    async (event, interactive: unknown, presentationRevision: unknown, diagnostic: unknown) => {
      if (
        event.sender.id !== islandWindow?.webContents.id ||
        typeof interactive !== 'boolean' ||
        presentationRevision !== islandPresentationRevision ||
        isQuitting
      )
        return
      const fields = islandInteractiveDiagnostic(diagnostic)
      islandDiagnostics.record('interactive', {
        ...fields,
        interactive,
        reason: 'received',
        accepted: islandPresentationVisible,
        revision: islandPresentationRevision
      })
      if (!islandPresentationVisible) return
      islandWindow.setIgnoreMouseEvents(!interactive, { forward: true })
      if (interactive && persistedState.settings.island.displayMode === 'taskbar') {
        startIslandPointerTracking(islandWindow, islandPresentationRevision)
      } else {
        stopIslandPointerTracking(islandWindow)
      }
      islandDiagnostics.record('native', {
        ...fields,
        reason: 'interactive-applied',
        ignore: !interactive,
        forward: true,
        revision: islandPresentationRevision
      })
    }
  )

  ipcMain.handle(CHANNELS.islandOpenTask, async (event, threadId: unknown) => {
    if (resolveRendererRole(event.sender.id) !== 'island' || typeof threadId !== 'string')
      return false
    const task = currentIslandSnapshot.tasks.find((candidate) => candidate.threadId === threadId)
    if (!task) return false
    try {
      if (shouldNavigateIslandTask(task.source)) {
        await shell.openExternal(`codex://threads/${encodeURIComponent(threadId)}`)
      }
      codexActivity?.markViewed(task.requests[0]?.id ?? task.latestEventId)
      return true
    } catch {
      return false
    }
  })

  ipcMain.handle(CHANNELS.islandDismissTask, async (event, threadId: unknown) => {
    if (resolveRendererRole(event.sender.id) !== 'island' || typeof threadId !== 'string')
      return false
    return codexActivity?.dismissTask(threadId) ?? false
  })

  ipcMain.handle(CHANNELS.antigravitySidecarStatus, async () => {
    return antigravitySidecarInstallPromise ?? antigravitySidecarStatus ?? getAntigravitySidecarStatus()
  })

  ipcMain.handle(CHANNELS.installAntigravitySidecar, async (event) => {
    if (
      event.sender.id !== panelWindow?.webContents.id ||
      event.senderFrame !== event.sender.mainFrame ||
      persistedState.settings.agentId !== 'antigravity'
    ) {
      throw new Error('请在 Antigravity 详情面板安装 Sidecar')
    }
    const status = await updateAntigravitySidecarInstallation()
    if (persistedState.settings.agentId === 'antigravity') void refreshStatus({ queueIfBusy: true })
    return status
  })

  // 打开诊断日志目录:目录可能尚未创建(日志懒写入),先兜底建目录再定位,避免打开空路径
  ipcMain.handle(CHANNELS.openDiagLogFolder, async () => {
    const directory = resolveDiagLogDirectory()
    try {
      await mkdir(directory, { recursive: true })
      await shell.openPath(directory)
    } catch {
      logDiag('open-diag-log-folder failed')
    }
  })

  // 下载已检测到的新版本安装包;进度经 updateProgress 通道推送
  ipcMain.handle(CHANNELS.downloadUpdate, async () => {
    await downloadUpdate()
  })

  // 退出并运行安装程序,覆盖升级
  ipcMain.handle(CHANNELS.installUpdate, async () => {
    installUpdate()
  })
}

function createTray(): void {
  const image = nativeImage.createFromPath(TRAY_ICON_PATH)
  tray = new Tray(image.isEmpty() ? TRAY_ICON_PATH : image.resize({ width: 16, height: 16 }))
  tray.on('click', () => {
    toggleWindowVisibility()
  })
  refreshTrayMenu()
}

function refreshTrayMenu(): void {
  if (!tray) {
    return
  }

  // 托盘菜单与胶囊右键菜单共用同一模板(刷新/显示隐藏/详情/设置/退出),不含投送和检查更新
  tray.setContextMenu(Menu.buildFromTemplate(buildCapsuleContextMenuTemplate()))
  tray.setToolTip(buildTrayTooltip())
}

function getTrayLabels(): Record<
  'refresh' | 'toggle' | 'details' | 'team' | 'settings' | 'checkUpdate' | 'quit',
  string
> {
  if (persistedState.settings.locale === 'en-US') {
    return {
      refresh: 'Refresh',
      toggle: 'Show/Hide',
      details: 'Details',
      team: 'Team',
      settings: 'Settings',
      checkUpdate: 'Check for updates',
      quit: 'Quit'
    }
  }

  return {
    refresh: '刷新',
    toggle: '显示/隐藏',
    details: '详情',
    team: '团队',
    settings: '设置',
    checkUpdate: '检查更新',
    quit: '退出'
  }
}

// 胶囊右键菜单:托盘子集,去掉投送和检查更新
function buildCapsuleContextMenuTemplate(): MenuItemConstructorOptions[] {
  const labels = getTrayLabels()
  return [
    {
      label: labels.refresh,
      enabled: canRefreshStatus(),
      click: () => {
        void refreshStatus({ recheckAntigravity: true })
      }
    },
    {
      label: labels.toggle,
      click: () => {
        toggleWindowVisibility()
      }
    },
    {
      label: labels.details,
      click: () => {
        openDetailsFromTray()
      }
    },
    {
      label: labels.team,
      click: () => {
        openTeamFromTray()
      }
    },
    {
      label: labels.settings,
      click: () => {
        openSettingsFromTray()
      }
    },
    {
      label: labels.checkUpdate,
      click: () => {
        void (async () => {
          const result = await checkForUpdates()
          if (result.available && result.version) {
            sendToRenderers(CHANNELS.updateProgress, {
              stage: 'available',
              version: result.version
            })
          }
        })()
      }
    },
    { type: 'separator' },
    {
      label: labels.quit,
      click: () => {
        quitApp()
      }
    }
  ]
}

function buildTrayTooltip(): string {
  const agentName = currentSnapshot.agentId === 'antigravity' ? 'Antigravity' : 'Codex'
  const windowTexts = currentSnapshot.rateLimits.map(formatTrayWindowText)
  const suffix = currentSnapshot.isRefreshing
    ? persistedState.settings.locale === 'en-US'
      ? ' · refreshing'
      : ' · 刷新中'
    : ''

  if (windowTexts.length === 0) {
    return persistedState.settings.locale === 'en-US'
      ? `${agentName} status unavailable${suffix}`
      : `${agentName} 暂无额度数据${suffix}`
  }

  return `${[agentName, ...windowTexts].join('  ')}${suffix}`
}

function formatTrayWindowText(windowState: UsageSnapshot['rateLimits'][number]): string {
  const percentage =
    persistedState.settings.percentageMode === 'used'
      ? windowState.usedPercent
      : windowState.remainingPercent

  return percentage === undefined
    ? `${windowState.label} --`
    : `${windowState.label} ${Math.round(percentage)}%`
}

function toggleWindowVisibility(): void {
  if (!mainWindow) {
    return
  }

  if (mainWindow.isVisible()) {
    userHidCapsule = true
    mainWindow.hide()
  } else {
    userHidCapsule = false
    // 用户主动点击托盘:即使无数据也显示(守卫仅拦自动 show 路径,不拦用户主动操作)
    applyCapsuleRuntimeBounds()
    mainWindow.show()
    mainWindow.focus()
  }
}

function handleCapsuleDisplayChange(): void {
  if (capsuleMinimalRuntime) applyCapsuleRuntimeBounds({ refresh: true })
  else if (mainWindow?.isVisible()) showWindow()
}

function showWindow(): void {
  if (!mainWindow) {
    return
  }
  // 自动 show 路径(second-instance/resume/display-metrics)在无数据时不提前显示,
  // 避免空壳先露;数据就绪后由 capsuleReady 驱动显示
  if (!hasCapsuleData(getCapsuleSnapshot())) {
    return
  }

  applyCapsuleRuntimeBounds()
  mainWindow.show()
  mainWindow.focus()
}

// 数据就绪判定:首次刷新完成(无论成功/失败/无凭据)后 snapshot 带 generatedAt,
// 启动初始空快照(createEmptySnapshot)无此字段
function hasCapsuleData(snapshot: UsageSnapshot): boolean {
  return (
    snapshot.generatedAt !== undefined ||
    snapshot.capsuleQuotas?.codex !== undefined ||
    snapshot.capsuleQuotas?.antigravity !== undefined
  )
}

function openSettingsFromTray(): void {
  openPanelWindow('settings')
}

function openDetailsFromTray(): void {
  openPanelWindow('details')
}

function openTeamFromTray(): void {
  openPanelWindow('team')
}

function prepareToQuit(): void {
  isQuitting = true
  capsuleDragSize = undefined
  capsuleDiagnostics?.stop()
  islandWindowDiagnostics?.stop()
  islandRendererReady = false
  islandPresentationVisible = false
  clearRefreshTimer()
  clearCodexAuthWatcher()
  clearAntigravityQuotaWatcher()
  clearAntigravityQuotaExpiryTimer()
  windowKeeper?.stop()
  fullscreenMonitor?.stop()
  void codexActivity?.stop()
  tray?.destroy()
  panelWindow?.destroy()
  islandWindow?.destroy()
}

function quitApp(): void {
  prepareToQuit()
  app.quit()
}

function watchCodexAuthFile(): void {
  watchedCodexAuthPath = resolveCodexAuthPath()
  watchFile(watchedCodexAuthPath, { interval: 2000 }, (current, previous) => {
    if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) {
      return
    }

    void refreshStatus({ forceCredentialCheck: true })
  })
}

function clearCodexAuthWatcher(): void {
  if (!watchedCodexAuthPath) {
    return
  }

  unwatchFile(watchedCodexAuthPath)
  watchedCodexAuthPath = undefined
}

function syncAntigravityQuotaWatcher(): void {
  const { agentId, capsuleContentMode } = persistedState.settings
  // 多组展示只读取已有 Sidecar 文件，插件安装沿用用户选择 Antigravity 的入口。
  if (agentId === 'antigravity') {
    void updateAntigravitySidecarInstallation().catch((error: unknown) =>
      logDiag(`antigravity-sidecar install error=${formatDiagError(error)}`)
    )
  }
  const nextPath =
    agentId === 'antigravity' || capsuleContentMode === 'multi'
      ? resolveAntigravityQuotaFilePath()
      : undefined
  if (watchedAntigravityQuotaPath === nextPath) {
    return
  }
  clearAntigravityQuotaWatcher()
  if (!nextPath) {
    return
  }
  watchedAntigravityQuotaPath = nextPath
  watchFile(nextPath, { interval: 2000 }, (current, previous) => {
    if (current.mtimeMs === previous.mtimeMs && current.size === previous.size) {
      return
    }
    if (persistedState.settings.capsuleContentMode === 'multi') {
      // 本地文件有新值时立即发布，慢速 Codex 查询不应阻塞它。
      void refreshMultiQuotaSource('antigravity')
    } else if (persistedState.settings.agentId === 'antigravity') {
      void refreshStatus({ queueIfBusy: true })
    }
  })
}

function updateAntigravitySidecarInstallation(): Promise<AntigravitySidecarStatus> {
  if (antigravitySidecarInstallPromise) return antigravitySidecarInstallPromise
  antigravitySidecarInstallPromise = ensureAntigravitySidecarInstalled({
    resourcesPath: ANTIGRAVITY_PACKAGED_RESOURCES_PATH
  })
    .then((status) => {
      antigravitySidecarStatus = status
      if (
        !isQuitting &&
        persistedState.settings.agentId === 'antigravity' &&
        currentSnapshot.agentId === 'antigravity'
      ) {
        setCurrentSnapshot(currentSnapshot)
        broadcastSnapshot()
      }
      return status
    })
    .finally(() => {
      antigravitySidecarInstallPromise = undefined
    })
  return antigravitySidecarInstallPromise
}

function clearAntigravityQuotaExpiryTimer(): void {
  if (antigravityQuotaExpiryTimer !== undefined) clearTimeout(antigravityQuotaExpiryTimer)
  antigravityQuotaExpiryTimer = undefined
}

function syncAntigravityQuotaExpiryTimer(): void {
  clearAntigravityQuotaExpiryTimer()
  const expiry = Math.min(
    getNextAntigravityQuotaExpiry(currentSnapshot) ?? Infinity,
    capsuleGeminiQuota?.['5h']?.validUntilMs ?? Infinity,
    capsuleGeminiQuota?.['7d']?.validUntilMs ?? Infinity
  )
  if (isQuitting || !Number.isFinite(expiry)) return

  const delay = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, expiry - Date.now()))
  antigravityQuotaExpiryTimer = setTimeout(expireCurrentAntigravityQuota, delay)
  antigravityQuotaExpiryTimer.unref()
}

function expireCurrentAntigravityQuota(): void {
  if (isQuitting) return
  const now = Date.now()
  const active = getActiveGeminiQuota(capsuleGeminiQuota, now)
  const capsuleChanged = active !== capsuleGeminiQuota
  capsuleGeminiQuota = active
  const expiry = getNextAntigravityQuotaExpiry(currentSnapshot)
  if (expiry === undefined || expiry > now) {
    if (capsuleChanged) sendCapsuleSnapshot()
    syncAntigravityQuotaExpiryTimer()
    return
  }
  setCurrentSnapshot(currentSnapshot)
  syncCapsuleWindowBounds()
  broadcastSnapshot()
  refreshTrayMenu()
}

function clearAntigravityQuotaWatcher(): void {
  if (!watchedAntigravityQuotaPath) {
    return
  }

  unwatchFile(watchedAntigravityQuotaPath)
  watchedAntigravityQuotaPath = undefined
}

function syncRefreshTimer(): void {
  clearRefreshTimer()
  if (persistedState.settings.refreshMode !== 'auto' || !canRefreshStatus()) {
    return
  }

  refreshTimer = setInterval(() => {
    void refreshStatus()
  }, persistedState.settings.refreshIntervalSeconds * 1000)
}

function clearRefreshTimer(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = undefined
  }
}

// 合并本机与同组成员，分别投影 GPT 和 Gemini 额度。
function buildTeamPeers(snapshot: UsageSnapshot): TeamPeer[] {
  const selfName =
    persistedState.settings.teamNickname && persistedState.settings.teamNickname.trim().length > 0
      ? persistedState.settings.teamNickname
      : '我'
  const showQuota = isCodexQuotaSnapshot(snapshot)
  const short = showQuota ? getShortWindow(snapshot) : undefined
  const long = showQuota ? getLongWindow(snapshot) : undefined
  const selfPeer: TeamPeer = {
    id: persistedState.peerId ?? 'self',
    nickname: selfName,
    isSelf: true,
    authMode: showQuota ? snapshot.authMode : 'api',
    remainingPercent: showQuota ? getSelfRemaining(snapshot) : undefined,
    shortWindow: short
      ? { label: short.label, remainingPercent: short.remainingPercent }
      : undefined,
    longWindow: long ? { label: long.label, remainingPercent: long.remainingPercent } : undefined,
    resetCreditCount: showQuota ? snapshot.resetCredit?.availableCount : undefined,
    antigravityGeminiQuota: getSelectedGeminiQuota(snapshot),
    tokenUsage: getCachedTokenTotals(),
    costUsage: getCachedCostTotals(),
    tokenUsageByAgent: getCachedAgentTokenTotals(),
    appVersion: app.getVersion(),
    updatedAt: new Date().toISOString()
  }
  return [selfPeer, ...lanService.getPeers()]
}

function shouldWarmAntigravityUsage(settings: Pick<AppSettings, 'agentId' | 'teamGroup'>): boolean {
  if (settings.agentId === 'antigravity') return true
  const identity = parseTeamIdentity(settings.teamGroup)
  return identity.valid && Boolean(identity.group)
}

function syncTeamUsageTotals(): void {
  const totals = getCachedAgentTokenTotals()
  const self = currentSnapshot.teamPeers?.find((peer) => peer.isSelf)
  if (!totals || self?.tokenUsageByAgent === totals) return
  setCurrentSnapshot({ ...currentSnapshot, teamPeers: buildTeamPeers(currentSnapshot) })
  broadcastSnapshot()
  lanService.broadcastSnapshot()
}

function isCodexQuotaSnapshot(snapshot: UsageSnapshot): boolean {
  return (
    persistedState.settings.agentId === 'codex' &&
    (snapshot.agentId === undefined || snapshot.agentId === 'codex') &&
    snapshot.authMode === 'chatgpt'
  )
}

function getSelectedGeminiQuota(snapshot: UsageSnapshot): PeerSnapshot['antigravityGeminiQuota'] {
  return persistedState.settings.agentId === 'antigravity'
    ? getAntigravityGeminiQuota(snapshot, Date.now())
    : undefined
}

// 取短窗口(5h):windowMinutes < 1440 且最短的
function getShortWindow(snapshot: UsageSnapshot): RateLimitWindowSnapshot | undefined {
  const shorts = snapshot.rateLimits.filter(
    (w) => w.windowMinutes !== undefined && w.windowMinutes < 1440
  )
  shorts.sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0))
  return shorts[0]
}

// 取长窗口(7d):windowMinutes >= 1440 且最短的
function getLongWindow(snapshot: UsageSnapshot): RateLimitWindowSnapshot | undefined {
  const longs = snapshot.rateLimits.filter(
    (w) => w.windowMinutes !== undefined && w.windowMinutes >= 1440
  )
  longs.sort((a, b) => (a.windowMinutes ?? 0) - (b.windowMinutes ?? 0))
  return longs[0]
}

// 取本机剩余额度百分比:优先短窗口(5h 等),无短窗口则用长窗口(7d)兜底;无任何窗口返回 undefined
function getSelfRemaining(snapshot: UsageSnapshot): number | undefined {
  const rateLimits = snapshot.rateLimits
  const short = rateLimits.find((w) => w.windowMinutes === undefined || w.windowMinutes < 1440)
  if (short?.remainingPercent !== undefined) return short.remainingPercent
  const long = rateLimits.find((w) => w.windowMinutes !== undefined && w.windowMinutes >= 1440)
  return long?.remainingPercent
}

// 仅广播已选工具的派生额度和汇总。
function getLanSnapshot(): PeerSnapshot {
  const snapshot = currentSnapshot
  const showQuota = isCodexQuotaSnapshot(snapshot)
  const short = showQuota ? getShortWindow(snapshot) : undefined
  const long = showQuota ? getLongWindow(snapshot) : undefined
  return {
    nickname: persistedState.settings.teamNickname ?? '我',
    authMode: showQuota ? snapshot.authMode : 'api',
    remainingPercent: showQuota ? getSelfRemaining(snapshot) : undefined,
    weeklyResetsAt: long?.resetsAt,
    resetCreditCount: showQuota ? snapshot.resetCredit?.availableCount : undefined,
    shortWindow: short
      ? { label: short.label, remainingPercent: short.remainingPercent }
      : undefined,
    longWindow: long ? { label: long.label, remainingPercent: long.remainingPercent } : undefined,
    antigravityGeminiQuota: getSelectedGeminiQuota(snapshot),
    tokenUsage: getCachedTokenTotals(),
    costUsage: getCachedCostTotals(),
    tokenUsageByAgent: getCachedAgentTokenTotals(),
    appVersion: app.getVersion()
  }
}

// 团队口令非空时启动/重启 LAN service,空则停止
function syncLanService(): void {
  const group = persistedState.settings.teamGroup ?? ''
  lastTeamAdminAllowed = isTeamAdmin(group)
  const identity = parseTeamIdentity(group)
  lanService.stop()
  if (!identity.valid || !identity.group) {
    syncTeamActivity()
    return
  }
  lanService.start({
    peerId: persistedState.peerId ?? 'self',
    nickname: persistedState.settings.teamNickname ?? '我',
    group,
    activityEnabled: persistedState.settings.activityEnabled,
    onActivityMessage: (peerId, message) => {
      void teamActivity
        ?.receive(peerId, message)
        .catch((error: unknown) => teamActivity?.report(error))
    },
    getSnapshot: getLanSnapshot,
    onPeersChange: () => {
      teamActivity?.onPeersChanged()
      // peer 变化时把最新 peer 表合并进 snapshot 并推送前端
      setCurrentSnapshot({
        ...currentSnapshot,
        teamPeers: buildTeamPeers(currentSnapshot)
      })
      broadcastSnapshot()
    },
    onMessage: (message) => {
      handleBroadcastMessage(message)
    },
    onReaction: (reaction) => {
      sendToRenderers(CHANNELS.reaction, reaction)
    }
  })
  syncTeamActivity()
}

function refreshTeamAdminAccess(): void {
  if (isTeamAdmin(persistedState.settings.teamGroup) === lastTeamAdminAllowed) return
  // 设备授权变化时重新握手，撤回对端缓存的管理员角色。
  syncLanService()
  broadcastPreferences()
}

function handleBroadcastMessage(message: BroadcastMessage): void {
  if (typeof message.text !== 'string') {
    return
  }
  const announcementText = parseAnnouncementText(message.text)
  if (announcementText === undefined) {
    if (message.text.startsWith(ANNOUNCEMENT_PREFIX)) {
      return
    }
    sendToRenderers(CHANNELS.broadcastMessage, message)
    return
  }

  const selfPeerId = persistedState.peerId ?? 'self'
  currentAnnouncement = createAnnouncementState({ ...message, text: announcementText }, selfPeerId)
  broadcastAnnouncement()
}

function markCurrentAnnouncementRead(id: string): void {
  if (!currentAnnouncement) {
    return
  }
  const nextAnnouncement = markAnnouncementRead(currentAnnouncement, id)
  if (nextAnnouncement === currentAnnouncement) {
    return
  }
  currentAnnouncement = nextAnnouncement
  broadcastAnnouncement()
}

function broadcastAnnouncement(): void {
  sendToRenderers(CHANNELS.announcementUpdated, currentAnnouncement)
}

function collectAgentSnapshot(agentId: AgentId): Promise<UsageSnapshot> {
  if (agentId === 'codex') return collectUsageSnapshot()
  if (agentId === 'antigravity') return collectAntigravityUsageSnapshot()
  return Promise.resolve(createApiModeSnapshot(agentId))
}

function updateCapsuleQuota(source: keyof CapsuleQuotas, snapshot?: UsageSnapshot): boolean {
  if (source === 'codex') {
    const previous = capsuleCodexQuota
    capsuleCodexQuota = snapshot && getCodexCapsuleQuota(snapshot)
    return (
      previous?.weekly !== capsuleCodexQuota?.weekly ||
      previous?.fiveHour !== capsuleCodexQuota?.fiveHour
    )
  }
  const now = Date.now()
  const previous = capsuleGeminiQuota
  capsuleGeminiQuota = snapshot && getAntigravityGeminiQuota(snapshot, now)
  if (
    previous?.['5h']?.validUntilMs !== capsuleGeminiQuota?.['5h']?.validUntilMs ||
    previous?.['7d']?.validUntilMs !== capsuleGeminiQuota?.['7d']?.validUntilMs
  ) {
    syncAntigravityQuotaExpiryTimer()
  }
  // 旧窗口可能已在另一次广播里隐藏，此时相同百分比也需要重新显示。
  return (
    getActiveGeminiQuota(previous, now) !== previous ||
    previous?.['5h']?.remainingPercent !== capsuleGeminiQuota?.['5h']?.remainingPercent ||
    previous?.['7d']?.remainingPercent !== capsuleGeminiQuota?.['7d']?.remainingPercent
  )
}

async function refreshMultiQuotaSource(
  source: keyof CapsuleQuotas,
  options?: QuotaRefreshOptions
): Promise<void> {
  const selected = source === persistedState.settings.agentId
  const fileRead = source === 'antigravity' ? ++capsuleGeminiReadRevision : undefined
  const request =
    source === 'codex' && !selected
      ? collectCodexCapsuleUsageSnapshot()
      : collectAgentSnapshot(source)
  // 文件事件会立即广播所选 Agent 的完整快照，一次广播即可更新胶囊和详情。
  const projection = refreshCapsuleSource(
    source,
    request,
    fileRead,
    !selected || options !== undefined
  )
  if (selected) await Promise.all([projection, refreshSelectedSnapshot(request, options, fileRead)])
  else await projection
}

async function refreshCapsuleSource(
  source: keyof CapsuleQuotas,
  request: Promise<UsageSnapshot>,
  fileRead: number | undefined,
  sendChanges: boolean
): Promise<void> {
  const revision = agentSelectionRevision
  let snapshot: UsageSnapshot | undefined
  try {
    snapshot = await request
  } catch (error) {
    logDiag(`capsule quota source=${source} error=${formatDiagError(error)}`)
  }
  if (
    isQuitting ||
    revision !== agentSelectionRevision ||
    persistedState.settings.capsuleContentMode !== 'multi' ||
    (fileRead !== undefined && fileRead !== capsuleGeminiReadRevision)
  )
    return
  if (updateCapsuleQuota(source, snapshot) && sendChanges) sendCapsuleSnapshot()
}

async function refreshStatus(options: QuotaRefreshOptions = {}): Promise<void> {
  if (isQuitting) return
  if (refreshPromise) {
    if (options.forceCredentialCheck || options.recheckAntigravity || options.queueIfBusy) {
      pendingRefreshOptions = { ...pendingRefreshOptions, ...options }
    }
    return refreshPromise
  }

  if (options.forceCredentialCheck) invalidateQuotaCaches()

  if (!options.forceCredentialCheck && !canRefreshStatus() && currentSnapshot.generatedAt) {
    syncRefreshTimer()
    return
  }

  setCurrentSnapshot({
    ...currentSnapshot,
    isRefreshing: true
  })
  broadcastSnapshot()
  refreshTrayMenu()

  refreshPromise = runQuotaRefresh(options)
  return refreshPromise
}

async function runQuotaRefresh(options: QuotaRefreshOptions): Promise<void> {
  const { agentId, capsuleContentMode } = persistedState.settings
  perfStart('refresh:collect')
  const updates: Promise<void>[] = []
  if (capsuleContentMode === 'multi') {
    updates.push(
      refreshMultiQuotaSource('codex', options),
      refreshMultiQuotaSource('antigravity', options)
    )
  }
  if (capsuleContentMode !== 'multi' || (agentId !== 'codex' && agentId !== 'antigravity')) {
    updates.push(refreshSelectedSnapshot(collectAgentSnapshot(agentId), options))
  }
  try {
    await Promise.all(updates)
  } finally {
    setCurrentSnapshot({ ...currentSnapshot, isRefreshing: false })
    syncCapsuleWindowBounds()
    broadcastSnapshot()
    refreshTrayMenu()
    syncRefreshTimer()
    refreshPromise = undefined
    const pending = pendingRefreshOptions
    pendingRefreshOptions = undefined
    if (pending) await refreshStatus(pending)
  }
}

async function refreshSelectedSnapshot(
  selectedRequest: Promise<UsageSnapshot>,
  options?: QuotaRefreshOptions,
  fileRead?: number
): Promise<void> {
  const { agentId } = persistedState.settings
  const selectionRevision = agentSelectionRevision
  const isCurrentAgent = (): boolean =>
    !isQuitting &&
    agentSelectionRevision === selectionRevision &&
    agentId === persistedState.settings.agentId
  const isLatestRead = (): boolean =>
    fileRead === undefined || fileRead === capsuleGeminiReadRevision
  let collected: UsageSnapshot | undefined
  try {
    collected = await selectedRequest
    if (options) perfEnd('refresh:collect')
    if (!isCurrentAgent() || (!isLatestRead() && !options?.recheckAntigravity)) return
    const previousTotals = getCachedAgentTokenTotals()
    // 文件事件先更新主详情和团队额度，Token 汇总可稍后完成。
    if (options) {
      perfStart('refresh:warm')
    } else {
      publishSelectedSnapshot(collected, currentSnapshot.tokenUsageUpdatedAt)
      refreshTrayMenu()
    }
    const usageTotals = await warmAllAgentUsageTotals({
      includeAntigravity: shouldWarmAntigravityUsage(persistedState.settings),
      recheckAntigravity: options?.recheckAntigravity
    })
    if (options) perfEnd('refresh:warm')
    if (!isCurrentAgent()) return
    if (!isLatestRead() && !(options?.recheckAntigravity && usageTotals)) return
    const usageUpdatedAt = usageTotals
      ? new Date().toISOString()
      : currentSnapshot.tokenUsageUpdatedAt
    if (
      !options &&
      (!usageTotals ||
        (previousTotals === usageTotals && usageUpdatedAt === currentSnapshot.tokenUsageUpdatedAt))
    )
      return
    // 手动重查的 Token 汇总可应用到较新的 Sidecar 快照，额度始终以最后一次读取为准。
    publishSelectedSnapshot(isLatestRead() ? collected : currentSnapshot, usageUpdatedAt)
  } catch (error) {
    if (options) {
      perfEnd('refresh:collect')
      perfEnd('refresh:warm')
    }
    if (!isCurrentAgent() || !isLatestRead()) return
    const failed = quotaRefreshErrorSnapshot(error, fileRead !== undefined && !collected)
    if (fileRead !== undefined) publishSelectedSnapshot(failed, currentSnapshot.tokenUsageUpdatedAt)
    else setCurrentSnapshot(failed)
    if (!options) refreshTrayMenu()
  }
}

function quotaRefreshErrorSnapshot(error: unknown, sidecarReadFailed: boolean): UsageSnapshot {
  const message = error instanceof Error ? error.message : String(error)
  const failed: UsageSnapshot = {
    ...currentSnapshot,
    isRefreshing: false,
    issues: Array.from(new Set([message, ...currentSnapshot.issues])).slice(0, 6)
  }
  if (!sidecarReadFailed) return failed
  return {
    ...failed,
    available: false,
    rateLimits: [],
    rateLimitSource: 'none',
    antigravityFreshUntilMs: undefined,
    officialIssue: message
  }
}

function publishSelectedSnapshot(collected: UsageSnapshot, tokenUsageUpdatedAt?: string): void {
  const multi = persistedState.settings.capsuleContentMode === 'multi'
  setCurrentSnapshot({
    ...collected,
    isRefreshing: multi && refreshPromise !== undefined,
    tokenUsageUpdatedAt,
    teamPeers: buildTeamPeers(collected)
  })
  if (multi) broadcastSnapshot()
  lanService.broadcastSnapshot()
}

function canRefreshStatus(): boolean {
  return (
    persistedState.settings.capsuleContentMode === 'multi' || currentSnapshot.canRefresh !== false
  )
}

function syncCapsuleWindowBounds(): void {
  // 新尺寸在松手结算时统一应用，避免同步刷新把贴边 Orb 拉回屏幕边缘。
  if (mainWindow && !mainWindow.isDestroyed() && !capsuleMinimalRuntime && !capsuleDragSize) {
    mainWindow.setBounds(resolveCapsuleBounds(persistedState.window))
  }
}

function applyCapsuleRuntimeBounds({
  fixed = !!capsuleMinimalRuntime?.drawing,
  refresh = false
}: { fixed?: boolean; refresh?: boolean } = {}): CapsuleMinimalDrawingAnchor | undefined {
  if (!mainWindow || mainWindow.isDestroyed()) return undefined
  if (!capsuleMinimalRuntime) {
    mainWindow.setBounds(resolveCapsuleBounds(persistedState.window))
    return undefined
  }
  const workArea = getTargetWorkArea(
    Math.round(capsuleMinimalRuntime.centerX),
    Math.round(capsuleMinimalRuntime.centerY)
  )
  if (fixed) {
    const applied = applyCapsuleMinimalWindow(mainWindow, capsuleMinimalRuntime, workArea, refresh)
    capsuleMinimalRuntime = applied.session
    return applied.anchor
  }
  const bounds = resolveCapsuleMinimalBounds(capsuleMinimalRuntime, workArea)
  capsuleMinimalRuntime = bounds
  mainWindow.setBounds(bounds)
  return undefined
}

function getCapsuleSnapshot(): UsageSnapshot {
  if (persistedState.settings.capsuleContentMode !== 'multi') return currentSnapshot
  return {
    ...currentSnapshot,
    capsuleQuotas: {
      codex: capsuleCodexQuota,
      antigravity: getGeminiCapsuleQuota(getActiveGeminiQuota(capsuleGeminiQuota, Date.now()))
    }
  }
}

function sendCapsuleSnapshot(): void {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send(CHANNELS.snapshotUpdated, getCapsuleSnapshot())
}

function broadcastSnapshot(): void {
  sendToRenderers(CHANNELS.snapshotUpdated, currentSnapshot, getCapsuleSnapshot())
}

function setCurrentSnapshot(nextSnapshot: UsageSnapshot): void {
  const nowMs = Date.now()
  const snapshot = expireAntigravityQuotaSnapshot(nextSnapshot, nowMs)
  const expired = snapshot !== nextSnapshot
  const previousGeminiQuota = expired
    ? currentSnapshot.teamPeers?.find((peer) => peer.isSelf)?.antigravityGeminiQuota
    : undefined
  currentSnapshot = {
    ...snapshot,
    ...(expired && { teamPeers: buildTeamPeers(snapshot) }),
    antigravitySidecar: snapshot.agentId === 'antigravity' ? antigravitySidecarStatus : undefined,
    windowKeeper: windowKeeper?.getStatus() ?? snapshot.windowKeeper
  }
  const isCodexSnapshot =
    currentSnapshot.agentId === undefined || currentSnapshot.agentId === 'codex'
  windowKeeper?.updateSnapshot(
    isCodexSnapshot ? currentSnapshot : createApiModeSnapshot(currentSnapshot.agentId)
  )
  syncAntigravityQuotaExpiryTimer()
  // 任何事件发现本机榜里的 Gemini 窗口到期时，同步撤下对端的旧值。
  if (
    !isQuitting &&
    ((previousGeminiQuota?.['5h']?.validUntilMs ?? Infinity) <= nowMs ||
      (previousGeminiQuota?.['7d']?.validUntilMs ?? Infinity) <= nowMs)
  )
    lanService.broadcastSnapshot()
}

function applyWindowKeeperStatus(status: NonNullable<UsageSnapshot['windowKeeper']>): void {
  currentSnapshot = {
    ...currentSnapshot,
    windowKeeper: status
  }
  broadcastSnapshot()
}

function persistWindowKeeperState(state: NonNullable<PersistedState['windowKeeper']>): void {
  persistedState = {
    ...persistedState,
    windowKeeper: state
  }
  queuePersistState()
}

function broadcastPreferences(): void {
  sendToRenderers(CHANNELS.preferencesUpdated, createPreferencesPayload())
}

function queueSyncIslandService(): void {
  islandSyncPromise = islandSyncPromise.then(syncIslandService).catch((error) => {
    logDiag(`island sync failed ${formatDiagError(error)}`)
    void codexActivity?.stop()
    codexActivity = undefined
    stopFullscreenMonitor()
    currentIslandSnapshot = createEmptyIslandSnapshot()
    broadcastIslandSnapshot()
    hideIslandImmediately('service-error')
  })
}

async function syncIslandService(): Promise<void> {
  if (!persistedState.settings.island.enabled) {
    await codexActivity?.stop()
    codexActivity = undefined
    currentIslandSnapshot = createEmptyIslandSnapshot()
    broadcastIslandSnapshot()
    hideIslandImmediately('disabled')
    stopFullscreenMonitor()
    // 关闭灵动岛即销毁窗口:确保全局鼠标钩子随窗口销毁彻底释放,不留到进程退出
    islandWindow?.destroy()
    islandWindow = null
    islandRendererReady = false
    islandPresentationVisible = false
    logDiag('island disabled: window destroyed')
    await uninstallCodexHooks(getDefaultCodexHooksPath(), join(app.getPath('userData'), 'hooks'))
    return
  }
  ensureIslandWindow()
  ensureFullscreenMonitor()
  refreshIslandPosition()
  await installIslandHooks()
  await codexActivity?.stop()
  codexActivity = undefined
  codexActivity = new CodexActivityService({
    executable: tryResolveCodexExecutable(),
    cwd: app.getPath('home'),
    descriptorPath: getIslandDescriptorPath(),
    viewedEventIds: persistedState.islandViewedEventIds,
    onViewedEventsChange: (eventIds) => {
      persistedState = { ...persistedState, islandViewedEventIds: eventIds }
      queuePersistState()
    },
    onSnapshot: (snapshot) => {
      currentIslandSnapshot = snapshot
      updateFullscreenAlertWindow(snapshot)
      if (shouldShowIsland()) {
        broadcastIslandSnapshot()
        syncIslandWindowVisibility('snapshot')
      } else {
        syncIslandWindowVisibility('snapshot')
        broadcastIslandSnapshot()
      }
    }
  })
  await codexActivity.start()
}

async function installIslandHooks(): Promise<void> {
  const userData = app.getPath('userData')
  await installCodexHooks({
    hooksPath: getDefaultCodexHooksPath(),
    installDirectory: join(userData, 'hooks'),
    sourceScriptPath: app.isPackaged
      ? join(process.resourcesPath, 'hooks', 'codex-status-hook.cjs')
      : join(app.getAppPath(), 'resources', 'hooks', 'codex-status-hook.cjs'),
    executablePath: process.execPath,
    descriptorPath: getIslandDescriptorPath()
  })
}

function getIslandDescriptorPath(): string {
  return join(app.getPath('userData'), 'codex-island-endpoint.json')
}

function tryResolveCodexExecutable(): string | undefined {
  try {
    return resolveCodexExecutable()
  } catch {
    return undefined
  }
}

// 执行态已在活动服务中合并；这里立即发送并去重，避免关键事件再次排队。
let lastIslandBroadcastPayload: string | undefined

function broadcastIslandSnapshot(): void {
  recordPerf('island:broadcastRequest')
  const snapshot = createIslandRendererSnapshot()
  const payload = JSON.stringify(snapshot)
  if (payload === lastIslandBroadcastPayload) return
  lastIslandBroadcastPayload = payload
  recordPerf('island:broadcastSent')
  if (islandWindow && !islandWindow.isDestroyed())
    islandWindow.webContents.send(CHANNELS.islandUpdated, snapshot)
  panelWindow?.webContents.send(CHANNELS.islandUpdated, snapshot)
}

function createIslandRendererSnapshot(): IslandSnapshot {
  const visibility = !persistedState.settings.island.enabled
    ? 'disabled'
    : persistedState.settings.island.displayMode === 'taskbar' && !islandTaskbarPlacement
      ? 'taskbar-unavailable'
      : currentIslandSnapshot.tasks.length === 0
        ? 'waiting'
        : isSelectedDisplayFullscreen() && Date.now() >= fullscreenAlertUntil
          ? 'fullscreen'
          : 'visible'
  return { ...currentIslandSnapshot, visibility }
}

function syncIslandWindowVisibility(reason: string): void {
  if (isQuitting || islandWindow?.isDestroyed()) return
  const visible = shouldShowIsland()
  // 栏内定位依赖 HWND 上的原生探针；几何未就绪时也要保留隐藏窗口采样。
  if (
    visible ||
    (persistedState.settings.island.enabled &&
      persistedState.settings.island.displayMode === 'taskbar')
  ) {
    ensureIslandWindow()
  }
  setIslandPresentation(visible, false, reason)
}

function shouldShowIsland(): boolean {
  const fullscreenSuppressed = isSelectedDisplayFullscreen() && Date.now() >= fullscreenAlertUntil
  islandFullscreenSuppressed = fullscreenSuppressed
  return (
    persistedState.settings.island.enabled &&
    currentIslandSnapshot.tasks.length > 0 &&
    (persistedState.settings.island.displayMode !== 'taskbar' ||
      islandTaskbarPlacement !== undefined) &&
    !fullscreenSuppressed
  )
}

function setIslandPresentation(visible: boolean, force: boolean, reason: string): void {
  const window = islandWindow
  if (!window || window.isDestroyed()) return
  if (visible && !islandRendererReady) return
  if (!force && visible && islandPresentationVisible && window.isVisible()) return
  if (!force && !visible && !islandPresentationVisible) return

  const revision = ++islandPresentationRevision
  const presentation: IslandPresentation = { revision, visible }
  islandDiagnostics.record('presentation', {
    reason,
    revision,
    visible,
    enabled: persistedState.settings.island.enabled,
    taskCount: currentIslandSnapshot.tasks.length,
    fullscreenSuppressed: islandFullscreenSuppressed,
    alertUntil: fullscreenAlertUntil
  })
  if (!visible) {
    stopIslandPointerTracking(window)
    // 隐藏即释放全局鼠标钩子(不带 forward),不再保留到窗口销毁
    window.setIgnoreMouseEvents(true)
    islandDiagnostics.record('native', {
      reason: 'hide-request',
      revision,
      ignore: true,
      forward: false
    })
    islandPresentationVisible = false
    window.webContents.send(CHANNELS.islandPresentation, presentation)
    return
  }

  refreshIslandPosition()
  showIslandWindow(window)
  window.setIgnoreMouseEvents(true, { forward: true })
  islandDiagnostics.record('native', { reason: 'show', revision, ignore: true, forward: true })
  window.webContents.setBackgroundThrottling(false)
  islandPresentationVisible = true
  window.webContents.send(CHANNELS.islandPresentation, presentation)
  logDiag(`island shown revision=${revision} forward armed`)
}

function hideIslandImmediately(reason: string): void {
  if (islandWindow) stopIslandPointerTracking(islandWindow)
  const revision = ++islandPresentationRevision
  islandPresentationVisible = false
  islandDiagnostics.record('presentation', { reason, revision, visible: false })
  islandWindow?.webContents.send(CHANNELS.islandPresentation, {
    revision,
    visible: false
  } satisfies IslandPresentation)
  islandWindow?.setIgnoreMouseEvents(true)
  if (islandWindow)
    islandDiagnostics.record('native', {
      reason: 'hide-immediate',
      revision,
      ignore: true,
      forward: false
    })
  islandWindow?.webContents.setBackgroundThrottling(true)
  islandWindow?.hide()
}

function ensureFullscreenMonitor(): void {
  if (fullscreenMonitor) return
  fullscreenMonitor = new WindowsFullscreenMonitor(
    (state) => {
      recordPerf('fullscreen:change')
      fullscreenState = state
      syncIslandWindowVisibility('fullscreen-change')
      broadcastIslandSnapshot()
    },
    () => {
      fullscreenState = undefined
      syncIslandWindowVisibility('fullscreen-reset')
      broadcastIslandSnapshot()
    }
  )
  fullscreenMonitor.start()
  logDiag('fullscreen monitor started')
}

function stopFullscreenMonitor(): void {
  fullscreenMonitor?.stop()
  fullscreenMonitor = undefined
  fullscreenState = undefined
  fullscreenAlertUntil = 0
  lastIslandAttentionKey = undefined
  if (fullscreenAlertTimer) clearTimeout(fullscreenAlertTimer)
  fullscreenAlertTimer = undefined
}

function updateFullscreenAlertWindow(snapshot: IslandSnapshot): void {
  const task = snapshot.tasks.find((candidate) => {
    const status = getDisplayStatus(candidate)
    return status === 'waiting-approval' || status === 'waiting-input' || status === 'failed'
  })
  if (!task) return
  const key = task.requests[0]?.id ?? task.latestEventId
  if (key === lastIslandAttentionKey) return
  lastIslandAttentionKey = key
  fullscreenAlertUntil = Date.now() + ISLAND_ALERT_DURATION_MS
  if (fullscreenAlertTimer) clearTimeout(fullscreenAlertTimer)
  fullscreenAlertTimer = setTimeout(
    () => {
      syncIslandWindowVisibility('fullscreen-alert-expired')
      broadcastIslandSnapshot()
    },
    Math.max(0, fullscreenAlertUntil - Date.now())
  )
}

function isSelectedDisplayFullscreen(): boolean {
  if (!fullscreenState?.fullscreen) return false
  const selected = getIslandDisplay()
  const bounds = fullscreenState.monitor
  return (
    selected.bounds.x === bounds.x &&
    selected.bounds.y === bounds.y &&
    selected.bounds.width === bounds.width &&
    selected.bounds.height === bounds.height
  )
}

function createPreferencesPayload(): PreferencesPayload {
  return {
    settings: persistedState.settings,
    teamAdminAllowed: isTeamAdmin(persistedState.settings.teamGroup),
    window: persistedState.window,
    panel: persistedState.panel
  }
}

function syncLaunchAtLoginPreference(settings: AppSettings): AppSettings {
  const normalizedSettings = normalizeSettings(settings)

  if (!isLaunchAtLoginSupported()) {
    return {
      ...normalizedSettings,
      launchAtLogin: false
    }
  }

  app.setLoginItemSettings({
    openAtLogin: normalizedSettings.launchAtLogin
  })

  return {
    ...normalizedSettings,
    launchAtLogin: app.getLoginItemSettings().openAtLogin
  }
}

function isLaunchAtLoginSupported(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
}

function isPanelView(value: unknown): value is PanelView {
  return value === 'details' || value === 'team' || value === 'settings'
}

function normalizeShowPanelOptions(value: unknown): ShowPanelOptions {
  if (!value || typeof value !== 'object') {
    return {}
  }
  const options = value as Record<string, unknown>
  const focusTarget =
    options.focusTarget === 'announcement' || options.focusTarget === 'messages'
      ? options.focusTarget
      : undefined
  return {
    focusUpdate: options.focusUpdate === true,
    focusTarget,
    forceOpen: options.forceOpen === true
  }
}

function openPanelWindow(view?: PanelView): void {
  if (view !== undefined) currentPanelView = view
  if (!panelWindow || panelWindow.isDestroyed()) {
    // 新窗口页面未加载,command 收不到;focusUpdate 留给 bootstrap 消费
    panelRevealPending = true
    panelWindow = createPanelWindow()
    return
  }
  const isVisible = panelWindow.isVisible()
  if (!isVisible) {
    panelWindow.setBounds(resolvePanelBounds(persistedState.panel.x, persistedState.panel.y))
    // 先以完全透明状态进入可见绘制，避免隐藏窗口停帧或复用旧合成帧。
    panelRevealPending = true
    panelWindow.setOpacity(0)
    panelWindow.webContents.setBackgroundThrottling(false)
    panelWindow.showInactive()
  }

  const command: RendererCommandPayload =
    view === undefined
      ? { type: 'reveal-panel' }
      : {
          type: 'show-panel-view',
          panelView: view,
          focusUpdate: consumeFocusUpdate(),
          focusTarget: consumeFocusTarget()
        }
  panelWindow.webContents.send(CHANNELS.command, command)

  // 隐藏窗口等目标页面完成绘制后由 panelReady 显示，避免旧页面先露一帧。
  if (isVisible) {
    panelWindow.focus()
  }
}

// 读取并清除一次性定位标志:已存在窗口由 command 消费,新窗口由 bootstrap 消费
function consumeFocusUpdate(): boolean {
  const value = panelFocusUpdate
  panelFocusUpdate = false
  return value
}

function consumeFocusTarget(): PanelFocusTarget | undefined {
  const value = panelFocusTarget
  panelFocusTarget = undefined
  return value
}

function moveCapsuleWindow(payload: CapsuleDragMovePayload): WindowPreferences {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return persistedState.window
  }

  if (!capsuleDragSize) {
    const bounds = mainWindow.getBounds()
    capsuleDragSize = {
      width: bounds.width,
      height: bounds.height,
      viewMode: persistedState.window.viewMode
    }
  }
  const nextPreferences = resolveDraggedCapsuleWindow(payload)
  applyCapsuleWindowPreferences(nextPreferences, true)
  return persistedState.window
}

function finishCapsuleWindowDrag(): WindowPreferences {
  // 隐藏窗口和指针取消都可能结束同一次拖动，只结算一次贴边位置。
  if (!capsuleDragSize) return persistedState.window
  capsuleDragSize = undefined
  if (!mainWindow || mainWindow.isDestroyed()) return persistedState.window
  applyCapsuleWindowPreferences(resolveSettledCapsuleWindow(persistedState.window))
  broadcastPreferences()
  return persistedState.window
}

function applyCapsuleWindowPreferences(
  preferences: WindowPreferences,
  allowFloatingOrb = false
): void {
  const bounds = resolveCapsuleBounds(preferences, allowFloatingOrb)
  persistedState = {
    ...persistedState,
    window: {
      ...preferences,
      x: bounds.x,
      y: bounds.y
    }
  }
  mainWindow?.setBounds(bounds)
  queuePersistState()
}

function resolveDraggedCapsuleWindow(payload: CapsuleDragMovePayload): WindowPreferences {
  const currentBounds = mainWindow?.getBounds() ?? resolveCapsuleBounds(persistedState.window)
  const offsetX = clamp(
    getFiniteNumber(payload.offsetX, currentBounds.width / 2),
    0,
    currentBounds.width
  )
  const offsetY = clamp(
    getFiniteNumber(payload.offsetY, currentBounds.height / 2),
    0,
    currentBounds.height
  )
  const screenX = getFiniteNumber(payload.screenX, currentBounds.x + offsetX)
  const screenY = getFiniteNumber(payload.screenY, currentBounds.y + offsetY)
  const desiredX = Math.round(screenX - offsetX)
  const desiredY = Math.round(screenY - offsetY)
  const workArea = getTargetWorkArea(desiredX, desiredY)
  const workAreaRight = workArea.x + workArea.width
  const isDraggingOrb =
    persistedState.window.viewMode === 'orb' && Boolean(persistedState.window.dockEdge)
  const size = resolveCapsuleWindowSize(isDraggingOrb ? 'orb' : 'capsule')
  const x = clamp(
    desiredX,
    workArea.x + CAPSULE_DOCK_EDGE_GAP,
    workAreaRight - size.width - CAPSULE_DOCK_EDGE_GAP
  )
  const y = clamp(
    desiredY,
    workArea.y + CAPSULE_EDGE_GAP,
    workArea.y + workArea.height - size.height - CAPSULE_EDGE_GAP
  )

  return {
    x,
    y,
    viewMode: isDraggingOrb ? 'orb' : 'capsule',
    dockEdge: isDraggingOrb ? persistedState.window.dockEdge : undefined
  }
}

function resolveSettledCapsuleWindow(preferences: WindowPreferences): WindowPreferences {
  if (preferences.viewMode === 'orb' && preferences.dockEdge) {
    return resolveSettledOrbWindow(preferences)
  }

  const capsuleBounds = resolveCapsuleBounds({
    ...preferences,
    viewMode: 'capsule',
    dockEdge: undefined
  })
  const workArea = getTargetWorkArea(capsuleBounds.x, capsuleBounds.y)
  const workAreaRight = workArea.x + workArea.width
  const workAreaBottom = workArea.y + workArea.height
  const capsuleSize = resolveCapsuleWindowSize('capsule')
  const orbSize = resolveCapsuleWindowSize('orb')
  const capsuleRight = capsuleBounds.x + capsuleSize.width
  let dockEdge: DockEdge | undefined

  if (capsuleBounds.x <= workArea.x + CAPSULE_DOCK_THRESHOLD) {
    dockEdge = 'left'
  } else if (capsuleRight >= workAreaRight - CAPSULE_DOCK_THRESHOLD) {
    dockEdge = 'right'
  }

  if (!dockEdge) {
    // 横版胶囊吸附上下边缘:松手时贴近上下边则贴齐该边
    const nearTop = capsuleBounds.y <= workArea.y + CAPSULE_DOCK_THRESHOLD
    const nearBottom =
      capsuleBounds.y + capsuleSize.height >= workAreaBottom - CAPSULE_DOCK_THRESHOLD
    return {
      x: capsuleBounds.x,
      y: nearTop
        ? workArea.y + CAPSULE_EDGE_GAP
        : nearBottom
          ? workAreaBottom - capsuleSize.height - CAPSULE_EDGE_GAP
          : capsuleBounds.y,
      viewMode: 'capsule'
    }
  }

  const y = clamp(
    capsuleBounds.y + Math.round((capsuleSize.height - orbSize.height) / 2),
    workArea.y + CAPSULE_EDGE_GAP,
    workAreaBottom - orbSize.height - CAPSULE_EDGE_GAP
  )

  return {
    x:
      dockEdge === 'left'
        ? workArea.x + CAPSULE_DOCK_EDGE_GAP
        : workAreaRight - orbSize.width - CAPSULE_DOCK_EDGE_GAP,
    y,
    viewMode: 'orb',
    dockEdge
  }
}

function resolveSettledOrbWindow(preferences: WindowPreferences): WindowPreferences {
  const orbBounds = resolveCapsuleBounds(preferences, true)
  const workArea = getTargetWorkArea(orbBounds.x, orbBounds.y)
  const workAreaRight = workArea.x + workArea.width
  const workAreaBottom = workArea.y + workArea.height
  const capsuleSize = resolveCapsuleWindowSize('capsule')
  const orbSize = resolveCapsuleWindowSize('orb')
  const orbRight = orbBounds.x + orbSize.width
  const orbBottom = orbBounds.y + orbSize.height
  const keepsLeftDock =
    preferences.dockEdge === 'left' && orbBounds.x <= workArea.x + CAPSULE_UNDOCK_THRESHOLD
  const keepsRightDock =
    preferences.dockEdge === 'right' && orbRight >= workAreaRight - CAPSULE_UNDOCK_THRESHOLD

  if (keepsLeftDock || keepsRightDock) {
    return {
      x:
        preferences.dockEdge === 'left'
          ? workArea.x + CAPSULE_DOCK_EDGE_GAP
          : workAreaRight - orbSize.width - CAPSULE_DOCK_EDGE_GAP,
      y: orbBounds.y,
      viewMode: 'orb',
      dockEdge: preferences.dockEdge
    }
  }

  // 未停靠:转横版胶囊。竖版贴近上下边缘时,横版吸附贴齐该边,否则按竖版中心对齐
  const nearTop = orbBounds.y <= workArea.y + CAPSULE_UNDOCK_THRESHOLD
  const nearBottom = orbBottom >= workAreaBottom - CAPSULE_UNDOCK_THRESHOLD
  return {
    x: clamp(
      orbBounds.x + Math.round((orbSize.width - capsuleSize.width) / 2),
      workArea.x + CAPSULE_EDGE_GAP,
      workAreaRight - capsuleSize.width - CAPSULE_EDGE_GAP
    ),
    y: nearTop
      ? workArea.y + CAPSULE_EDGE_GAP
      : nearBottom
        ? workAreaBottom - capsuleSize.height - CAPSULE_EDGE_GAP
        : clamp(
            orbBounds.y + Math.round((orbSize.height - capsuleSize.height) / 2),
            workArea.y + CAPSULE_EDGE_GAP,
            workAreaBottom - capsuleSize.height - CAPSULE_EDGE_GAP
          ),
    viewMode: 'capsule'
  }
}

function resolveCapsuleBounds(
  windowPreferences: WindowPreferences,
  allowFloatingOrb = false
): Rectangle {
  const viewMode =
    windowPreferences.viewMode === 'orb' && (windowPreferences.dockEdge || allowFloatingOrb)
      ? windowPreferences.viewMode
      : 'capsule'
  const { width, height } = resolveCapsuleWindowSize(viewMode)
  const workArea = getTargetWorkArea(windowPreferences.x, windowPreferences.y)
  const fallbackX = workArea.x + workArea.width - width - 40
  const fallbackY = workArea.y + 36
  const maxX = Math.max(
    workArea.x + CAPSULE_EDGE_GAP,
    workArea.x + workArea.width - width - CAPSULE_EDGE_GAP
  )
  const maxY = Math.max(
    workArea.y + CAPSULE_EDGE_GAP,
    workArea.y + workArea.height - height - CAPSULE_EDGE_GAP
  )
  const x =
    viewMode === 'orb' && windowPreferences.dockEdge === 'left' && !allowFloatingOrb
      ? workArea.x + CAPSULE_DOCK_EDGE_GAP
      : viewMode === 'orb' && windowPreferences.dockEdge === 'right' && !allowFloatingOrb
        ? workArea.x + workArea.width - width - CAPSULE_DOCK_EDGE_GAP
        : clamp(
            typeof windowPreferences.x === 'number' ? Math.round(windowPreferences.x) : fallbackX,
            viewMode === 'orb' ? workArea.x + CAPSULE_DOCK_EDGE_GAP : workArea.x + CAPSULE_EDGE_GAP,
            viewMode === 'orb' ? workArea.x + workArea.width - width - CAPSULE_DOCK_EDGE_GAP : maxX
          )

  return {
    x,
    y: clamp(
      typeof windowPreferences.y === 'number' ? Math.round(windowPreferences.y) : fallbackY,
      workArea.y + CAPSULE_EDGE_GAP,
      maxY
    ),
    width,
    height
  }
}

function resolveCapsuleWindowSize(viewMode: 'capsule' | 'orb'): {
  width: number
  height: number
} {
  // 拖动坐标和边界夹取都必须按实际窗口尺寸计算；finish 后清除此快照再用最新缓存。
  if (capsuleDragSize?.viewMode === viewMode)
    return { width: capsuleDragSize.width, height: capsuleDragSize.height }
  const mode = persistedState.settings.capsuleContentMode
  const contentSize = capsuleContentSizes[mode][viewMode]
  if (contentSize && (mode === 'multi' || currentSnapshot.authMode === 'api')) return contentSize
  // 订阅模式只展示单个窗口(5h 优先,无 5h 取 7d 兜底),尺寸不随 rateLimits 数量变化,
  // 避免 5h 回来后窗口从 160 撑到 250 而内容不变产生大片空白
  return viewMode === 'orb'
    ? { width: ORB_WINDOW_SIZE.width, height: SINGLE_ORB_WINDOW_HEIGHT }
    : { width: SINGLE_CAPSULE_WINDOW_WIDTH, height: CAPSULE_WINDOW_SIZE.height }
}

function resolvePanelBounds(x?: number, y?: number): Rectangle {
  const width = PANEL_WINDOW_SIZE.width
  const height = PANEL_WINDOW_SIZE.height
  const workArea = getTargetWorkArea(x, y)
  const fallbackX = workArea.x + workArea.width - width - 40
  const fallbackY = workArea.y + 120
  const maxX = Math.max(workArea.x + 8, workArea.x + workArea.width - width - 8)
  const maxY = Math.max(workArea.y + 8, workArea.y + workArea.height - height - 8)

  return {
    x: clamp(typeof x === 'number' ? Math.round(x) : fallbackX, workArea.x + 8, maxX),
    y: clamp(typeof y === 'number' ? Math.round(y) : fallbackY, workArea.y + 8, maxY),
    width,
    height
  }
}

function sendToRenderers(
  channel: string,
  payload: unknown,
  capsulePayload: unknown = payload
): void {
  mainWindow?.webContents.send(channel, capsulePayload)
  capsuleHoverWindow?.webContents.send(channel, payload)
  panelWindow?.webContents.send(channel, payload)
  islandWindow?.webContents.send(channel, payload)
}

function resolveRendererRole(webContentsId: number): RendererWindowRole {
  if (islandWindow?.webContents.id === webContentsId) return 'island'
  if (capsuleHoverWindow?.webContents.id === webContentsId) return 'hover'
  return panelWindow?.webContents.id === webContentsId ? 'panel' : 'capsule'
}

function getTargetWorkArea(x?: number, y?: number): Rectangle {
  if (typeof x === 'number' && typeof y === 'number') {
    return screen.getDisplayNearestPoint({ x, y }).workArea
  }
  return screen.getPrimaryDisplay().workArea
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function getFiniteNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function queueSettingsUpdate(
  update: () => Promise<PreferencesPayload>
): Promise<PreferencesPayload> {
  const result = settingsUpdateQueue.then(update)
  settingsUpdateQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

function queuePersistState(): void {
  if (persistTimer) {
    clearTimeout(persistTimer)
  }

  persistTimer = setTimeout(() => {
    persistTimer = undefined
    void savePersistedState(persistedState).catch((error: unknown) =>
      logDiag(`state save failed ${formatDiagError(error)}`)
    )
  }, 180)
}

async function initializeTeamActivity(): Promise<void> {
  try {
    const service = new TeamActivityService({
      directory: join(app.getPath('userData'), 'activity'),
      transport: lanService,
      readInput: () => {
        const state = powerMonitor.getSystemIdleState(1)
        return {
          idleSeconds: powerMonitor.getSystemIdleTime(),
          kind: state === 'locked' ? 'locked' : state === 'unknown' ? 'unknown' : 'idle'
        }
      }
    })
    await service.initialize()
    teamActivity = service
  } catch (error) {
    teamActivityFailure = `活动服务初始化失败：${error instanceof Error ? error.message : String(error)}`
    logDiag(`activity initialize failed ${formatDiagError(error)}`)
  }
}

function syncTeamActivity(): void {
  const settings = persistedState.settings
  const identity = parseTeamIdentity(settings.teamGroup)
  teamActivity?.configure({
    team: identity.valid && identity.group ? hashGroup(settings.teamGroup ?? '') : '',
    peerId: persistedState.peerId!,
    nickname: settings.teamNickname ?? '我',
    enabled: settings.activityEnabled && process.platform === 'win32',
    admin: isTeamAdmin(settings.teamGroup),
    thresholdMinutes: settings.activityIdleThresholdMinutes
  })
}

function requireActivityPanel(event: Electron.IpcMainInvokeEvent, admin = true): void {
  if (
    !panelWindow ||
    panelWindow.isDestroyed() ||
    event.sender.id !== panelWindow.webContents.id ||
    event.senderFrame !== event.sender.mainFrame
  )
    throw new Error('活动接口仅允许主面板调用')
  if (admin && !isTeamAdmin(persistedState.settings.teamGroup))
    throw new Error('仅团队管理员可以查看活动统计')
}

function handleActivitySystemEvent(event: 'lock' | 'unlock' | 'suspend' | 'resume'): void {
  void teamActivity?.systemEvent(event).catch((error: unknown) => teamActivity?.report(error))
}
