import { Fragment, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import App from '../../src/renderer/src/App'
import CapsuleHover from '../../src/renderer/src/CapsuleHover'
import {
  DEFAULT_SETTINGS,
  DEFAULT_WINDOW_PREFERENCES,
  createEmptySnapshot
} from '../../src/shared/capsule'
import { createEmptyIslandSnapshot } from '../../src/shared/island'
import { formatAbsoluteDate, formatCountdownShort } from '../../src/renderer/src/formatters'
import { useDisplayClock } from '../../src/renderer/src/useDisplayClock'

const params = new URLSearchParams(location.search)
const RootMode = params.has('strict') ? StrictMode : Fragment
const role = params.get('role') ?? 'panel'
const fixtureWindowPreferences =
  params.get('dock') === 'right'
    ? { ...DEFAULT_WINDOW_PREFERENCES, viewMode: 'orb', dockEdge: 'right' }
    : DEFAULT_WINDOW_PREFERENCES
const collectedSnapshot = JSON.parse(params.get('snapshot') ?? 'null')
let fixtureSettings = {
  ...DEFAULT_SETTINGS,
  locale: params.get('locale') ?? 'en-US',
  activityEnabled: false,
  ...(collectedSnapshot && {
    agentId: collectedSnapshot.agentId,
    capsuleMinimalMode: role === 'capsule'
  }),
  ...(params.get('contentMode') && { capsuleContentMode: params.get('contentMode') })
}
const root = createRoot(document.getElementById('root'))
const listeners = new Map()
const pendingVisibilityQueries = []
const deliveries = new Map()
const capsuleHoverRequests = []
const capsuleMinimalPayloads = []
const capsuleSizeRequests = []
const counts = {
  visibilityQueries: 0,
  panelReady: 0,
  settingsWrites: 0,
  tokenUsageReads: 0
}
let visible = false
let now = 1_800_000_000_000
let intervalId = 0
let intervalStarts = 0
const intervals = new Map()
const nativeDateTimeFormat = Intl.DateTimeFormat
let dateTimeFormatCount = 0

Date.now = () => now
Intl.DateTimeFormat = function (...args) {
  dateTimeFormatCount++
  return new nativeDateTimeFormat(...args)
}

window.setInterval = (callback, delay) => {
  const id = ++intervalId
  intervals.set(id, { callback, delay })
  intervalStarts++
  return id
}
window.clearInterval = (id) => intervals.delete(id)

function on(name, listener) {
  const group = listeners.get(name) ?? new Set()
  group.add(listener)
  listeners.set(name, group)
  return () => group.delete(listener)
}

function emit(name, value) {
  for (const listener of listeners.get(name) ?? []) {
    deliveries.set(name, (deliveries.get(name) ?? 0) + 1)
    listener(value)
  }
}

function makeSnapshot() {
  if (collectedSnapshot) return collectedSnapshot
  const snapshot = {
    ...createEmptySnapshot(),
    authMode: 'chatgpt',
    generatedAt: new Date(now).toISOString(),
    rateLimits:
      params.get('reset') === 'false'
        ? []
        : [
            {
              id: 'window',
              label: '5h',
              windowMinutes: 300,
              resetsAt: new Date(now + 3_600_000).toISOString(),
              usedPercent: 10,
              remainingPercent: 90
            }
          ],
    resetCredit: { expiresAt: new Date(now + 90_000).toISOString(), availableCount: 1 }
  }
  return snapshot
}

window.codexStatus = {
  bootstrap: async () => ({
    settings: { ...fixtureSettings },
    teamAdminAllowed: false,
    window: { ...fixtureWindowPreferences },
    snapshot: makeSnapshot(),
    role,
    panelView: 'details',
    version: 'test',
    announcement: null,
    island: createEmptyIslandSnapshot(),
    islandDiagnostics: false
  }),
  getPanelVisibility: () => {
    counts.visibilityQueries++
    return new Promise((resolve) => pendingVisibilityQueries.push(resolve))
  },
  onPanelVisibilityChanged: (listener) => on('visibility', listener),
  onSnapshotUpdated: (listener) => on('snapshot', listener),
  onPreferencesUpdated: (listener) => on('preferences', listener),
  onIslandUpdated: (listener) => on('island', listener),
  onCommand: (listener) => on('command', listener),
  onUpdateProgress: (listener) => on('update', listener),
  onBroadcastMessage: (listener) => on('broadcast', listener),
  onAnnouncementUpdated: (listener) => on('announcement', listener),
  onReaction: (listener) => on('reaction', listener),
  notifyPanelReady: async () => {
    counts.panelReady++
  },
  notifyCapsuleReady: async () => {},
  getNetworkEgress: async () => ({}),
  getTokenUsage: async () => {
    counts.tokenUsageReads++
    return { available: false, generatedAt: '', days: [], totals: {}, models: [] }
  },
  getSpendUsage: async () => ({ available: false, generatedAt: '', days: [], total: 0 }),
  updateSettings: async (patch) => {
    counts.settingsWrites++
    fixtureSettings = { ...fixtureSettings, ...patch }
    return {
      settings: { ...fixtureSettings },
      teamAdminAllowed: false,
      window: fixtureWindowPreferences
    }
  },
  closePanel: async () => {},
  openExternal: async () => {},
  checkForUpdate: async () => ({ available: false }),
  openDiagLogFolder: async () => {},
  refreshStatus: async () => makeSnapshot(),
  getActivityBoard: async () => ({ members: [], date: '' }),
  refreshWorkCalendar: async () => ({}),
  markAnnouncementRead: async () => {},
  sendBroadcast: async () => ({ ok: true }),
  setCapsuleSize: async (payload) => {
    capsuleSizeRequests.push(payload)
  },
  setCapsuleMinimal: async (payload) => {
    capsuleMinimalPayloads.push(payload)
  },
  setCapsuleHoverVisible: async (visible) => {
    capsuleHoverRequests.push(visible)
  },
  notifyCapsuleHoverReady: async () => {},
  showPanel: async () => {},
  downloadUpdate: async () => {},
  installUpdate: async () => {},
  getTokenUsageRange: async () => ({
    available: false,
    generatedAt: '',
    days: [],
    totals: {},
    models: []
  })
}

function ClockProbe() {
  const value = useDisplayClock(true, true)
  return <output id="clock-probe">{value}</output>
}

function render() {
  root.render(
    <RootMode>
      {role === 'hover' ? <CapsuleHover /> : <App />}
      {params.get('probe') === 'true' ? <ClockProbe /> : null}
    </RootMode>
  )
}

window.memoryFixture = {
  counts,
  settings: () => ({ ...fixtureSettings }),
  capsuleHoverRequests,
  capsuleMinimalPayloads,
  capsuleSizeRequests,
  render,
  now: () => now,
  setNow: (value) => {
    now = value
  },
  activeIntervals: () => intervals.size,
  intervalStarts: () => intervalStarts,
  tick(count = 1) {
    for (let i = 0; i < count; i++) {
      now += 1000
      flushSync(() => {
        for (const timer of intervals.values()) timer.callback()
      })
    }
  },
  pendingQueries: () => pendingVisibilityQueries.length,
  resolveQueries(value) {
    for (const resolve of pendingVisibilityQueries.splice(0)) resolve(value)
  },
  setVisible(value) {
    visible = value
    emit('visibility', value)
  },
  visible: () => visible,
  listenerCount: (name) => listeners.get(name)?.size ?? 0,
  deliveryCount: (name) => deliveries.get(name) ?? 0,
  emit,
  dateTimeFormatCount: () => dateTimeFormatCount,
  makeSnapshot,
  formatAbsoluteDate,
  formatCountdownShort,
  expectedAbsoluteDate(value) {
    const date = new Date(value)
    const datePart = new nativeDateTimeFormat('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    }).format(date)
    const timePart = new nativeDateTimeFormat('en-US', {
      hour: 'numeric',
      minute: '2-digit'
    }).format(date)
    return `${datePart}, ${timePart}`
  }
}

render()
