import { contextBridge, ipcRenderer } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import type {
  AnnouncementState,
  AntigravitySidecarStatus,
  AppSettings,
  BootstrapPayload,
  BroadcastSendResult,
  CapsuleDragMovePayload,
  CapsuleMinimalDrawingAnchor,
  CapsuleMinimalPayload,
  CodexStatusApi,
  PanelView,
  PreferencesPayload,
  ReactionSendResult,
  ShowPanelOptions,
  SpendUsage,
  TokenUsageOverview,
  UpdateCheckResult,
  UsageSnapshot,
  UsageWindow,
  WindowPreferences
} from '../shared/capsule'
import type { IslandPresentation, IslandSnapshot } from '../shared/island'
import type { NetworkEgressResult } from '../shared/network-egress'
import type { IslandLayoutUpdate, IslandPointerUpdate } from '../shared/island-layout'
import {
  ACTIVITY_CHANNELS,
  type ActivityBoard,
  type WorkCalendarStatus
} from '../shared/activity.ts'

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
  islandLayout: 'codex-status:island-layout',
  islandPointer: 'codex-status:island-pointer',
  islandViewport: 'codex-status:island-viewport',
  islandMove: 'codex-status:island-move',
  islandNudge: 'codex-status:island-nudge',
  islandDragFinished: 'codex-status:island-drag-finished',
  islandInteractive: 'codex-status:island-interactive',
  islandDiagnostic: 'codex-status:island-diagnostic',
  islandOpenTask: 'codex-status:island-open-task',
  islandDismissTask: 'codex-status:island-dismiss-task',
  openDiagLogFolder: 'codex-status:open-diag-log-folder',
  antigravitySidecarStatus: 'codex-status:antigravity-sidecar-status',
  installAntigravitySidecar: 'codex-status:install-antigravity-sidecar'
} as const

const api: CodexStatusApi = {
  openSessionCleaner: () => ipcRenderer.invoke('session-cleaner:open') as Promise<void>,
  getAntigravitySidecarStatus: () =>
    ipcRenderer.invoke(CHANNELS.antigravitySidecarStatus) as Promise<AntigravitySidecarStatus>,
  installAntigravitySidecar: () =>
    ipcRenderer.invoke(CHANNELS.installAntigravitySidecar) as Promise<AntigravitySidecarStatus>,
  bootstrap: () => ipcRenderer.invoke(CHANNELS.bootstrap) as Promise<BootstrapPayload>,
  refreshStatus: () => ipcRenderer.invoke(CHANNELS.refresh) as Promise<UsageSnapshot>,
  getNetworkEgress: (locale, force = false) =>
    ipcRenderer.invoke(CHANNELS.networkEgress, locale, force) as Promise<NetworkEgressResult>,
  updateSettings: (patch: Partial<AppSettings>) =>
    ipcRenderer.invoke(CHANNELS.updateSettings, patch) as Promise<PreferencesPayload>,
  getActivityBoard: (date: string) =>
    ipcRenderer.invoke(ACTIVITY_CHANNELS.board, date) as Promise<ActivityBoard>,
  getPanelVisibility: () =>
    ipcRenderer.invoke(ACTIVITY_CHANNELS.panelVisibility) as Promise<boolean>,
  onPanelVisibilityChanged: (listener) =>
    subscribe(ACTIVITY_CHANNELS.panelVisibilityChanged, listener),
  refreshWorkCalendar: () =>
    ipcRenderer.invoke(ACTIVITY_CHANNELS.calendarRefresh) as Promise<WorkCalendarStatus>,
  closePanel: () => ipcRenderer.invoke(CHANNELS.closePanel) as Promise<void>,
  moveCapsuleWindow: (payload: CapsuleDragMovePayload) =>
    ipcRenderer.invoke(CHANNELS.moveCapsuleWindow, payload) as Promise<WindowPreferences>,
  finishCapsuleWindowDrag: () =>
    ipcRenderer.invoke(CHANNELS.finishCapsuleWindowDrag) as Promise<WindowPreferences>,
  openExternal: (url) => ipcRenderer.invoke(CHANNELS.openExternal, url) as Promise<void>,
  notifyPanelReady: () => ipcRenderer.invoke(CHANNELS.panelReady) as Promise<void>,
  notifyCapsuleReady: () => ipcRenderer.invoke(CHANNELS.capsuleReady) as Promise<void>,
  setCapsuleHoverVisible: (visible: boolean) =>
    ipcRenderer.invoke(CHANNELS.capsuleHoverVisible, visible) as Promise<void>,
  notifyCapsuleHoverReady: () => ipcRenderer.invoke(CHANNELS.capsuleHoverReady) as Promise<void>,
  showPanel: (view: PanelView, options?: ShowPanelOptions) =>
    ipcRenderer.invoke(CHANNELS.showPanel, view, options) as Promise<void>,
  checkForUpdate: () => ipcRenderer.invoke(CHANNELS.checkUpdate) as Promise<UpdateCheckResult>,
  getTokenUsage: (window: UsageWindow) =>
    ipcRenderer.invoke(CHANNELS.tokenUsage, window) as Promise<TokenUsageOverview>,
  getTokenUsageRange: (startMs: number, endMs: number) =>
    ipcRenderer.invoke(CHANNELS.tokenUsageRange, startMs, endMs) as Promise<TokenUsageOverview>,
  getSpendUsage: (window: UsageWindow) =>
    ipcRenderer.invoke(CHANNELS.spendUsage, window) as Promise<SpendUsage>,
  setCapsuleSize: (size) => ipcRenderer.invoke(CHANNELS.setCapsuleSize, size) as Promise<void>,
  setCapsuleMinimal: (payload: CapsuleMinimalPayload) =>
    ipcRenderer.invoke(
      CHANNELS.setCapsuleMinimal,
      payload
    ) as Promise<CapsuleMinimalDrawingAnchor | void>,
  sendBroadcast: (text: string) =>
    ipcRenderer.invoke(CHANNELS.sendBroadcast, text) as Promise<BroadcastSendResult>,
  markAnnouncementRead: (id: string) =>
    ipcRenderer.invoke(CHANNELS.markAnnouncementRead, id) as Promise<void>,
  acknowledgeAnnouncement: (id: string) =>
    ipcRenderer.invoke(CHANNELS.acknowledgeAnnouncement, id) as Promise<void>,
  sendReaction: (targetPeerId: string, action: 'add' | 'remove') =>
    ipcRenderer.invoke(CHANNELS.sendReaction, targetPeerId, action) as Promise<ReactionSendResult>,
  downloadUpdate: () => ipcRenderer.invoke(CHANNELS.downloadUpdate) as Promise<void>,
  installUpdate: () => ipcRenderer.invoke(CHANNELS.installUpdate) as Promise<void>,
  onSnapshotUpdated: (listener) => subscribe(CHANNELS.snapshotUpdated, listener),
  onPreferencesUpdated: (listener) => subscribe(CHANNELS.preferencesUpdated, listener),
  onCommand: (listener) => subscribe(CHANNELS.command, listener),
  onUpdateProgress: (listener) => subscribe(CHANNELS.updateProgress, listener),
  onBroadcastMessage: (listener) => subscribe(CHANNELS.broadcastMessage, listener),
  onAnnouncementUpdated: (listener: (state: AnnouncementState | null) => void) =>
    subscribe(CHANNELS.announcementUpdated, listener),
  onReaction: (listener) => subscribe(CHANNELS.reaction, listener),
  onIslandUpdated: (listener: (snapshot: IslandSnapshot) => void) =>
    subscribe(CHANNELS.islandUpdated, listener),
  onIslandPresentation: (listener: (presentation: IslandPresentation) => void) =>
    subscribe(CHANNELS.islandPresentation, listener),
  notifyIslandReady: () => ipcRenderer.invoke(CHANNELS.islandReady) as Promise<void>,
  notifyIslandHidden: (revision: number) =>
    ipcRenderer.invoke(CHANNELS.islandHidden, revision) as Promise<void>,
  onIslandLayout: (listener: (update: IslandLayoutUpdate) => void) =>
    subscribe(CHANNELS.islandLayout, listener),
  onIslandPointer: (listener: (update: IslandPointerUpdate) => void) =>
    subscribe(CHANNELS.islandPointer, listener),
  setIslandViewport: (request) =>
    ipcRenderer.invoke(CHANNELS.islandViewport, request) as Promise<IslandLayoutUpdate | undefined>,
  moveIslandWindow: (offset) => ipcRenderer.invoke(CHANNELS.islandMove, offset) as Promise<void>,
  nudgeIslandWindow: (direction) =>
    ipcRenderer.invoke(CHANNELS.islandNudge, direction) as Promise<void>,
  finishIslandWindowDrag: () => ipcRenderer.invoke(CHANNELS.islandDragFinished) as Promise<void>,
  logIslandDiagnostic: (batch) => ipcRenderer.send(CHANNELS.islandDiagnostic, batch),
  setIslandInteractive: (interactive, presentationRevision, diagnostic) =>
    ipcRenderer.invoke(
      CHANNELS.islandInteractive,
      interactive,
      presentationRevision,
      diagnostic
    ) as Promise<void>,
  openIslandTask: (threadId: string) =>
    ipcRenderer.invoke(CHANNELS.islandOpenTask, threadId) as Promise<boolean>,
  dismissIslandTask: (threadId: string) =>
    ipcRenderer.invoke(CHANNELS.islandDismissTask, threadId) as Promise<boolean>,
  openDiagLogFolder: () => ipcRenderer.invoke(CHANNELS.openDiagLogFolder) as Promise<void>
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('codexStatus', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI
  // @ts-ignore (define in dts)
  window.codexStatus = api
}

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrappedListener = (_event: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload)
  }

  ipcRenderer.on(channel, wrappedListener)
  return () => {
    ipcRenderer.removeListener(channel, wrappedListener)
  }
}
