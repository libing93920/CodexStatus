/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import {
  expireAntigravityQuotaSnapshot,
  getAntigravityGeminiQuota,
  getNextAntigravityQuotaExpiry
} from '../src/main/services/antigravity-quota.ts'
import { getCodexCapsuleQuota, getGeminiCapsuleQuota } from '../src/shared/capsule-quota.ts'
import { getActiveGeminiQuota } from '../src/main/services/lan-peer-snapshot.ts'
import { parseTeamIdentity } from '../src/shared/team-role.ts'

const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)
const updateSettings = parsed.statements
  .find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'registerIpcHandlers')
  ?.body.statements.find((node) =>
    node.getText(parsed).startsWith('ipcMain.handle(CHANNELS.updateSettings,')
  )
assert.ok(updateSettings)

function fixtureClock() {
  let now = Date.now()
  const timers = new Map()
  return {
    Date: class extends Date {
      constructor(value = now) {
        super(value)
      }

      static now() {
        return now
      }
    },
    setTimeout(callback, delay) {
      const timer = { unref: () => {} }
      timers.set(timer, { at: now + delay, callback })
      return timer
    },
    clearTimeout(timer) {
      timers.delete(timer)
    },
    advanceTo(next) {
      now = next
      for (const [timer, entry] of timers) {
        if (entry.at > now) continue
        timers.delete(timer)
        entry.callback()
      }
    }
  }
}

function fixture() {
  const pending = []
  const lanSnapshots = []
  const agentPending = { codex: [], codexCapsule: [], antigravity: [] }
  const rendererSnapshots = []
  const capsuleSnapshots = []
  const counts = {
    collected: 0,
    codexCapsuleCollected: 0,
    antigravityCollected: 0,
    apiSnapshotCreated: 0,
    quotaCleared: 0
  }
  const watchers = new Map()
  const clock = fixtureClock()
  const authPath = '/isolated/auth.json'
  const quotaPath = '/isolated/quota.json'
  const runtime = vm.createContext({
    ...clock,
    agentSelectionRevision: 0,
    refreshPromise: undefined,
    pendingRefreshOptions: undefined,
    watchedCodexAuthPath: undefined,
    watchedAntigravityQuotaPath: undefined,
    antigravityQuotaExpiryTimer: undefined,
    antigravitySidecarStatus: undefined,
    antigravitySidecarInstallPromise: undefined,
    capsuleCodexQuota: undefined,
    capsuleGeminiQuota: undefined,
    capsuleGeminiReadRevision: 0,
    ANTIGRAVITY_PACKAGED_RESOURCES_PATH: undefined,
    MAX_TIMER_DELAY_MS: 2_147_483_647,
    isQuitting: false,
    windowKeeper: undefined,
    currentSnapshot: { canRefresh: true, generatedAt: 'before', issues: [] },
    persistedState: { settings: { agentId: 'codex' } },
    expireAntigravityQuotaSnapshot,
    getAntigravityGeminiQuota,
    getNextAntigravityQuotaExpiry,
    getCodexCapsuleQuota,
    getGeminiCapsuleQuota,
    getActiveGeminiQuota,
    ensureAntigravitySidecarInstalled: async () => ({ installed: true }),
    resolveCodexAuthPath: () => authPath,
    resolveAntigravityQuotaFilePath: () => quotaPath,
    watchFile(file, _options, callback) {
      watchers.set(file, callback)
    },
    unwatchFile(file) {
      watchers.delete(file)
    },
    invalidateQuotaCaches() {
      counts.quotaCleared++
    },
    logDiag: () => undefined,
    formatDiagError: (error) => String(error),
    sendToRenderers: (_channel, snapshot, capsuleSnapshot) => {
      rendererSnapshots.push(snapshot)
      capsuleSnapshots.push(capsuleSnapshot)
    },
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (_channel, value) => capsuleSnapshots.push(value) }
    },
    refreshTrayMenu: () => undefined,
    perfStart: () => undefined,
    perfEnd: () => undefined,
    collectUsageSnapshot() {
      counts.collected++
      return new Promise((resolve) => {
        pending.push(resolve)
        agentPending.codex.push({ resolve })
      })
    },
    collectAntigravityUsageSnapshot() {
      counts.antigravityCollected++
      return new Promise((resolve, reject) => {
        pending.push(resolve)
        agentPending.antigravity.push({ resolve, reject })
      })
    },
    createApiModeSnapshot: (agentId) => {
      counts.apiSnapshotCreated++
      return snapshot('api', { agentId })
    },
    collectCodexCapsuleUsageSnapshot() {
      counts.codexCapsuleCollected++
      return new Promise((resolve, reject) => {
        agentPending.codexCapsule.push({ resolve, reject })
      })
    },
    warmAllAgentUsageTotals: async () => ({}),
    getCachedTokenTotals: () => ({}),
    getCachedCostTotals: () => ({}),
    getCachedAgentTokenTotals: () => ({}),
    app: { getVersion: () => 'test' },
    CHANNELS: { updateSettings: 'updateSettings' },
    ipcMain: { handle: (channel, handler) => (runtime[channel] = handler) },
    queueSettingsUpdate: (update) => update(),
    syncLaunchAtLoginPreference: (settings) => settings,
    queuePersistState: () => undefined,
    expireUsageCache: () => undefined,
    parseTeamIdentity,
    createEmptySnapshot: () => snapshot('none'),
    broadcastPreferences: () => undefined,
    syncLanService: () => undefined,
    syncTeamActivity: () => undefined,
    createPreferencesPayload: () => ({ settings: runtime.persistedState.settings }),
    lanService: {
      broadcastSnapshot: () => lanSnapshots.push(runtime.getLanSnapshot()),
      getPeers: () => []
    },
    syncCapsuleWindowBounds: () => undefined,
    syncRefreshTimer: () => undefined
  })
  const functions = [
    'collectAgentSnapshot',
    'updateCapsuleQuota',
    'refreshMultiQuotaSource',
    'refreshCapsuleSource',
    'refreshStatus',
    'runQuotaRefresh',
    'refreshSelectedSnapshot',
    'publishSelectedSnapshot',
    'quotaRefreshErrorSnapshot',
    'watchCodexAuthFile',
    'syncAntigravityQuotaWatcher',
    'clearAntigravityQuotaWatcher',
    'updateAntigravitySidecarInstallation',
    'setCurrentSnapshot',
    'syncAntigravityQuotaExpiryTimer',
    'clearAntigravityQuotaExpiryTimer',
    'expireCurrentAntigravityQuota',
    'buildTeamPeers',
    'shouldWarmAntigravityUsage',
    'syncTeamUsageTotals',
    'getLanSnapshot',
    'isCodexQuotaSnapshot',
    'getSelectedGeminiQuota',
    'getSelfRemaining',
    'getShortWindow',
    'getLongWindow',
    'canRefreshStatus',
    'getCapsuleSnapshot',
    'sendCapsuleSnapshot',
    'broadcastSnapshot'
  ].map((name) => {
    const declaration = parsed.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name
    )
    assert.ok(declaration, `missing ${name}`)
    return declaration.getText(parsed)
  })
  const javascript = ts.transpileModule([...functions, updateSettings.getText(parsed)].join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  vm.runInContext(javascript, runtime)
  return {
    runtime,
    counts,
    pending,
    rendererSnapshots,
    capsuleSnapshots,
    lanSnapshots,
    clock,
    resolveAgent(agentId, value, index = 0) {
      const [request] = agentPending[agentId].splice(index, 1)
      assert.ok(request, `no pending ${agentId} request`)
      request.resolve(value)
    },
    rejectAgent(agentId, error, index = 0) {
      const [request] = agentPending[agentId].splice(index, 1)
      assert.ok(request, `no pending ${agentId} request`)
      request.reject(error)
    },
    changeAuth: (...args) => watchers.get(authPath)(...args),
    changeQuota: (...args) => watchers.get(quotaPath)(...args)
  }
}

function snapshot(authMode, changes = {}) {
  return {
    authMode,
    canRefresh: true,
    generatedAt: authMode,
    issues: [],
    rateLimits: [],
    ...changes
  }
}

test('状态刷新仅在选中 Antigravity 或入组时读取该工具用量', async () => {
  const current = fixture()
  const { runtime } = current
  const requests = []
  runtime.warmAllAgentUsageTotals = async ({ includeAntigravity }) => {
    requests.push(includeAntigravity)
    return {}
  }
  for (const [agentId, teamGroup, authMode] of [
    ['codex', '', 'chatgpt'],
    ['codex', 'GM', 'chatgpt'],
    ['codex', 'team', 'chatgpt'],
    ['antigravity', '', 'antigravity']
  ]) {
    runtime.persistedState.settings = { agentId, teamGroup }
    const refreshed = runtime.refreshStatus()
    current.pending.shift()(snapshot(authMode, { agentId }))
    await refreshed
  }
  assert.deepEqual(requests, [false, false, true, true])
})

test('单模式第三方 Agent 只生成 API 主快照，不触发 Codex 或 Gemini 额度采集', async () => {
  const current = fixture()
  current.runtime.persistedState.settings = {
    agentId: 'claude',
    capsuleContentMode: 'single',
    refreshMode: 'manual'
  }
  await current.runtime.refreshStatus()
  assert.equal(current.counts.apiSnapshotCreated, 1)
  assert.equal(current.counts.collected, 0)
  assert.equal(current.counts.codexCapsuleCollected, 0)
  assert.equal(current.counts.antigravityCollected, 0)
})

test('手动模式入组补齐 Antigravity 用量，离组后立即释放并刷新本机榜单', async () => {
  const { runtime, lanSnapshots } = fixture()
  runtime.persistedState.settings = {
    agentId: 'codex',
    refreshMode: 'manual',
    island: { enabled: false }
  }
  let cachedTotals
  const releases = []
  runtime.expireUsageCache = ({ releaseAntigravity }) => {
    releases.push(releaseAntigravity)
    if (releaseAntigravity) cachedTotals = { '1d': { codex: 30 } }
  }
  runtime.getCachedAgentTokenTotals = () => cachedTotals
  runtime.warmAllAgentUsageTotals = async ({ includeAntigravity }) => {
    assert.equal(includeAntigravity, true)
    cachedTotals = { '1d': { codex: 30, antigravity: 21 } }
    return cachedTotals
  }
  await runtime.updateSettings(null, { teamGroup: 'team' })
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsageByAgent['1d'].antigravity, 21)
  assert.equal(lanSnapshots.at(-1).tokenUsageByAgent['1d'].antigravity, 21)
  await runtime.updateSettings(null, { teamGroup: '' })
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsageByAgent['1d'].antigravity, undefined)
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsageByAgent['1d'].codex, 30)
  assert.deepEqual(releases, [false, true])
})

test('刷新期间离组只作废旧用量，本轮仍接受同一工具的额度', async () => {
  const { runtime, pending } = fixture()
  runtime.persistedState.settings = {
    agentId: 'codex',
    teamGroup: 'team',
    refreshMode: 'manual',
    island: { enabled: false }
  }
  runtime.currentSnapshot = snapshot('chatgpt', { tokenUsageUpdatedAt: 'previous-usage' })
  const started = Promise.withResolvers()
  const pendingUsage = Promise.withResolvers()
  runtime.warmAllAgentUsageTotals = () => {
    started.resolve()
    return pendingUsage.promise
  }
  const refreshed = runtime.refreshStatus({ recheckAntigravity: true })
  pending.shift()(snapshot('chatgpt', { generatedAt: 'latest-quota' }))
  await started.promise
  await runtime.updateSettings(null, { teamGroup: '' })
  pendingUsage.resolve(undefined)
  await refreshed
  assert.equal(runtime.currentSnapshot.generatedAt, 'latest-quota')
  assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, 'previous-usage')
})

test('凭据切换发生在刷新中时，完成旧任务后补刷一次且合并重复变更', async () => {
  const current = fixture()
  const first = current.runtime.refreshStatus()
  const forced = current.runtime.refreshStatus({ forceCredentialCheck: true })
  const repeated = current.runtime.refreshStatus({ forceCredentialCheck: true })
  assert.equal(current.counts.collected, 1)
  current.pending.shift()(snapshot('chatgpt'))
  await new Promise(setImmediate)
  assert.equal(current.counts.collected, 2)
  current.pending.shift()(snapshot('api'))
  await Promise.all([first, forced, repeated])
  assert.equal(current.runtime.currentSnapshot.authMode, 'api')
  assert.equal(current.counts.collected, 2)
})

test('普通并发刷新复用现有任务，不额外扫描', async () => {
  const current = fixture()
  const first = current.runtime.refreshStatus()
  const duplicate = current.runtime.refreshStatus()
  current.pending.shift()(snapshot('api'))
  await Promise.all([first, duplicate])
  assert.equal(current.counts.collected, 1)
})

test('刷新期间的手动 Token 重查会补跑且保留同时到达的凭据刷新', async () => {
  const current = fixture()
  const { runtime } = current
  const rechecks = []
  runtime.persistedState.settings.agentId = 'antigravity'
  runtime.warmAllAgentUsageTotals = async (options) => {
    rechecks.push(options.recheckAntigravity === true)
    return {}
  }

  const first = runtime.refreshStatus()
  const manual = runtime.refreshStatus({ recheckAntigravity: true })
  const credential = runtime.refreshStatus({ forceCredentialCheck: true })
  current.pending.shift()(snapshot('antigravity', { agentId: 'antigravity' }))
  await new Promise(setImmediate)
  assert.deepEqual(rechecks, [false])
  assert.equal(current.counts.antigravityCollected, 2)
  assert.equal(current.counts.quotaCleared, 1)

  current.pending.shift()(snapshot('antigravity', { agentId: 'antigravity' }))
  await Promise.all([first, manual, credential])
  assert.deepEqual(rechecks, [false, true])
})

test('采集后的额度文件变更会合并补刷，在手动模式也读取新值', async () => {
  const current = fixture()
  current.runtime.persistedState.settings = { agentId: 'antigravity', refreshMode: 'manual' }
  current.runtime.syncAntigravityQuotaWatcher()
  let finishWarmup
  current.runtime.warmAllAgentUsageTotals = () =>
    new Promise((resolve) => {
      finishWarmup = resolve
    })
  const running = current.runtime.refreshStatus()
  current.pending.shift()(
    snapshot('antigravity', { agentId: 'antigravity', rateLimits: [{ remainingPercent: 20 }] })
  )
  await new Promise(setImmediate)
  assert.ok(finishWarmup)

  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  current.changeQuota({ mtimeMs: 3, size: 20 }, { mtimeMs: 2, size: 20 })
  current.runtime.warmAllAgentUsageTotals = async () => ({})
  finishWarmup({})
  await new Promise(setImmediate)
  assert.equal(current.counts.antigravityCollected, 2)
  current.pending.shift()(
    snapshot('antigravity', { agentId: 'antigravity', rateLimits: [{ remainingPercent: 90 }] })
  )
  await running
  assert.equal(current.runtime.currentSnapshot.rateLimits[0].remainingPercent, 90)
  assert.equal(current.counts.antigravityCollected, 2)
  assert.equal(current.counts.quotaCleared, 0)
})

test('手动模式在窗口重置和 Sidecar 同步超时各自到期时清除旧额度', () => {
  const { runtime, clock, counts, lanSnapshots } = fixture()
  runtime.persistedState.settings = { agentId: 'antigravity', refreshMode: 'manual' }
  const now = clock.Date.now()
  const quota = snapshot('antigravity', {
    agentId: 'antigravity',
    available: true,
    antigravityFreshUntilMs: now + 120_000,
    rateLimits: [
      {
        id: 'ag:Gemini:300',
        remainingPercent: 12,
        usedPercent: 88,
        resetsAt: new Date(now + 60_000).toISOString(),
        resetsInSeconds: 60
      },
      { id: 'ag:Gemini:10080', remainingPercent: 30, usedPercent: 70 }
    ]
  })
  runtime.setCurrentSnapshot({ ...quota, teamPeers: runtime.buildTeamPeers(quota) })
  assert.deepEqual(runtime.getLanSnapshot().antigravityGeminiQuota, {
    '5h': { remainingPercent: 12, validUntilMs: now + 60_000 },
    '7d': { remainingPercent: 30, validUntilMs: now + 120_000 }
  })
  clock.advanceTo(now + 60_000)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, undefined)
  assert.equal(runtime.currentSnapshot.rateLimits[0].resetsInSeconds, 0)
  assert.equal(runtime.currentSnapshot.rateLimits[1].remainingPercent, 30)
  assert.match(runtime.currentSnapshot.officialIssue, /部分窗口/)
  const weeklyOnly = { '7d': { remainingPercent: 30, validUntilMs: now + 120_000 } }
  assert.deepEqual(runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota, weeklyOnly)
  assert.deepEqual(lanSnapshots[0].antigravityGeminiQuota, weeklyOnly)
  assert.equal(lanSnapshots[0].longWindow, undefined)

  clock.advanceTo(now + 120_000)
  assert.equal(runtime.currentSnapshot.available, false)
  assert.equal(runtime.currentSnapshot.rateLimits[1].usedPercent, undefined)
  assert.match(runtime.currentSnapshot.officialIssue, /同步超时/)
  assert.equal(runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota, undefined)
  assert.equal(lanSnapshots.length, 2)
  assert.equal(lanSnapshots[1].antigravityGeminiQuota, undefined)
  assert.equal(counts.antigravityCollected, 0)
})

test('设置切换立即撤下旧 Gemini 额度，切走再切回也丢弃先前采集结果', async () => {
  const { runtime, clock, counts, pending, lanSnapshots } = fixture()
  runtime.persistedState.settings = { agentId: 'antigravity', island: { enabled: false } }
  const geminiSnapshot = (remainingPercent) =>
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: clock.Date.now() + 120_000,
      rateLimits: [{ id: 'ag:Gemini:10080', remainingPercent }]
    })
  const original = geminiSnapshot(17)
  runtime.setCurrentSnapshot({ ...original, teamPeers: runtime.buildTeamPeers(original) })
  const outdatedRefresh = runtime.refreshStatus()
  await runtime.updateSettings({}, { agentId: 'codex' })
  assert.equal(runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota, undefined)
  assert.equal(lanSnapshots.length, 1)
  assert.equal(lanSnapshots[0].antigravityGeminiQuota, undefined)

  await runtime.updateSettings({}, { agentId: 'antigravity' })
  assert.equal(lanSnapshots.length, 2)
  pending.shift()(original)
  await new Promise(setImmediate)
  assert.equal(counts.antigravityCollected, 2)
  assert.equal(lanSnapshots.length, 2)

  pending.shift()(geminiSnapshot(91))
  await outdatedRefresh
  assert.equal(lanSnapshots.length, 3)
  assert.equal(lanSnapshots[2].antigravityGeminiQuota['7d'].remainingPercent, 91)
  assert.equal(
    runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota['7d'].remainingPercent,
    91
  )
})

test('Sidecar 安装结果立即发布，失败后可用同一入口重试', async () => {
  const { runtime, counts } = fixture()
  runtime.persistedState.settings.agentId = 'antigravity'
  runtime.setCurrentSnapshot(snapshot('antigravity', { agentId: 'antigravity' }))
  runtime.ensureAntigravitySidecarInstalled = async () => ({
    installed: false,
    error: '无法写入插件目录'
  })
  runtime.syncAntigravityQuotaWatcher()
  await runtime.updateAntigravitySidecarInstallation()
  assert.equal(runtime.currentSnapshot.antigravitySidecar.error, '无法写入插件目录')

  runtime.ensureAntigravitySidecarInstalled = async () => ({ installed: true, nodeOnPath: false })
  await runtime.updateAntigravitySidecarInstallation()
  assert.equal(runtime.currentSnapshot.antigravitySidecar.installed, true)
  assert.equal(runtime.currentSnapshot.antigravitySidecar.nodeOnPath, false)
  assert.equal(counts.antigravityCollected, 0)
})

test('切换工具时仍补跑排队的刷新，即使旧快照禁止刷新', async () => {
  const current = fixture()
  current.runtime.currentSnapshot = snapshot('none', { agentId: 'codex', canRefresh: false })
  const oldRefresh = current.runtime.refreshStatus({ forceCredentialCheck: true })
  current.runtime.persistedState.settings.agentId = 'antigravity'
  const queuedRefresh = current.runtime.refreshStatus({ forceCredentialCheck: true })
  current.pending.shift()(snapshot('none', { agentId: 'codex', canRefresh: false }))

  await new Promise(setImmediate)
  assert.equal(current.counts.antigravityCollected, 1)
  current.pending.shift()(snapshot('antigravity', { agentId: 'antigravity' }))
  await Promise.all([oldRefresh, queuedRefresh])
  assert.equal(current.runtime.currentSnapshot.agentId, 'antigravity')
  assert.equal(current.runtime.currentSnapshot.canRefresh, true)
})

test('汇总期间切回 Codex 时首份新快照使用 Codex 本人额度', async () => {
  const current = fixture()
  const antigravity = snapshot('antigravity', { agentId: 'antigravity' })
  current.runtime.currentSnapshot = antigravity
  current.runtime.persistedState.settings.agentId = 'antigravity'

  let finishWarmup
  current.runtime.warmAllAgentUsageTotals = () =>
    new Promise((resolve) => {
      finishWarmup = resolve
    })
  const oldRefresh = current.runtime.refreshStatus()
  current.pending.shift()(antigravity)
  await new Promise(setImmediate)
  assert.ok(finishWarmup)

  current.runtime.persistedState.settings.agentId = 'codex'
  const queuedRefresh = current.runtime.refreshStatus({ forceCredentialCheck: true })
  current.runtime.warmAllAgentUsageTotals = async () => ({})
  finishWarmup()
  await new Promise(setImmediate)
  assert.equal(current.counts.collected, 1)
  current.pending.shift()(
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimits: [{ id: 'primary', label: '5h', windowMinutes: 300, remainingPercent: 73 }]
    })
  )
  await Promise.all([oldRefresh, queuedRefresh])
  assert.equal(current.runtime.currentSnapshot.teamPeers[0].authMode, 'chatgpt')
  assert.equal(current.runtime.currentSnapshot.teamPeers[0].remainingPercent, 73)
})

test('快速切走再切回 Antigravity 时不发布已过期的用量刷新', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings.agentId = 'antigravity'
  const warmup = Promise.withResolvers()
  runtime.warmAllAgentUsageTotals = () => warmup.promise
  const outdatedRefresh = runtime.refreshStatus()
  current.pending.shift()(snapshot('antigravity', { agentId: 'antigravity' }))
  await new Promise(setImmediate)

  runtime.persistedState.settings.agentId = 'codex'
  const switched = runtime.refreshStatus({ forceCredentialCheck: true })
  runtime.persistedState.settings.agentId = 'antigravity'
  const switchedBack = runtime.refreshStatus({ forceCredentialCheck: true })
  runtime.warmAllAgentUsageTotals = async () => ({})
  warmup.resolve(undefined)

  await new Promise(setImmediate)
  assert.equal(current.counts.antigravityCollected, 2)
  assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, undefined)
  current.pending.shift()(snapshot('antigravity', { agentId: 'antigravity' }))
  await Promise.all([outdatedRefresh, switched, switchedBack])
  assert.ok(runtime.currentSnapshot.tokenUsageUpdatedAt)
})

test('额度采集期间快速切走再切回时，局域网只收到新采集结果', async () => {
  const current = fixture()
  const { runtime } = current
  const outdatedRefresh = runtime.refreshStatus()
  runtime.persistedState.settings.agentId = 'antigravity'
  runtime.agentSelectionRevision += 1
  const switched = runtime.refreshStatus({ forceCredentialCheck: true })
  runtime.persistedState.settings.agentId = 'codex'
  runtime.agentSelectionRevision += 1
  const switchedBack = runtime.refreshStatus({ forceCredentialCheck: true })
  const quota = (remainingPercent) =>
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimits: [{ id: 'primary', label: '5h', windowMinutes: 300, remainingPercent }]
    })
  current.pending.shift()(quota(17))
  await new Promise(setImmediate)
  assert.equal(current.counts.collected, 2)
  assert.equal(current.lanSnapshots.length, 0)

  current.pending.shift()(quota(91))
  await Promise.all([outdatedRefresh, switched, switchedBack])
  assert.deepEqual(
    current.lanSnapshots.map((entry) => entry.remainingPercent),
    [91]
  )
})

test('明细补扫后同步本机和局域网排行，不重复广播或重启明细读取', () => {
  const { runtime, lanSnapshots } = fixture()
  runtime.persistedState.settings.agentId = 'antigravity'
  runtime.currentSnapshot = snapshot('antigravity', {
    agentId: 'antigravity',
    tokenUsageUpdatedAt: 'before'
  })
  const before = { '1d': { antigravity: 20 } }
  runtime.getCachedAgentTokenTotals = () => before
  runtime.currentSnapshot.teamPeers = runtime.buildTeamPeers(runtime.currentSnapshot)
  const recovered = { '1d': { antigravity: 30 } }
  runtime.getCachedAgentTokenTotals = () => recovered
  runtime.getCachedTokenTotals = () => ({ '1d': 30 })

  runtime.syncTeamUsageTotals()
  runtime.syncTeamUsageTotals()
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsageByAgent, recovered)
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsage['1d'], 30)
  assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, 'before')
  assert.equal(lanSnapshots.length, 1)
  assert.equal(lanSnapshots[0].tokenUsageByAgent, recovered)
  assert.equal(lanSnapshots[0].tokenUsage['1d'], 30)
})

test('Antigravity 额度时间不变时仍更新本地 Token 汇总时间', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings.agentId = 'antigravity'
  const quota = snapshot('antigravity', {
    agentId: 'antigravity',
    generatedAt: '2026-11-29T00:00:00.000Z'
  })
  for (const at of ['2026-11-29T00:01:00.000Z', '2026-11-29T00:02:00.000Z']) {
    runtime.advanceTo(Date.parse(at))
    const refresh = runtime.refreshStatus()
    current.pending.shift()(quota)
    await refresh
    assert.equal(runtime.currentSnapshot.generatedAt, quota.generatedAt)
    assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, at)
  }
})

test('auth.json 删除和重建都会清理订阅缓存并强制刷新', async () => {
  const current = fixture()
  current.runtime.watchCodexAuthFile()
  current.changeAuth({ mtimeMs: 0, size: 0 }, { mtimeMs: 1, size: 20 })
  assert.equal(current.counts.quotaCleared, 1)
  current.pending.shift()(snapshot('api'))
  await new Promise(setImmediate)
  current.changeAuth({ mtimeMs: 2, size: 30 }, { mtimeMs: 0, size: 0 })
  assert.equal(current.counts.quotaCleared, 2)
  current.pending.shift()(snapshot('chatgpt'))
  await new Promise(setImmediate)
  assert.equal(current.runtime.currentSnapshot.authMode, 'chatgpt')
  assert.equal(current.counts.collected, 2)
})

test('multi 每轮独立读取 Codex 与 Gemini，主 Agent 仍只进入主快照和团队榜', async () => {
  for (const agentId of ['codex', 'antigravity', 'claude']) {
    const current = fixture()
    const { runtime } = current
    runtime.persistedState.settings = {
      agentId,
      capsuleContentMode: 'multi',
      refreshMode: 'manual'
    }

    const refreshed = runtime.refreshStatus()
    assert.equal(current.counts.collected, agentId === 'codex' ? 1 : 0)
    assert.equal(current.counts.codexCapsuleCollected, agentId === 'codex' ? 0 : 1)
    assert.equal(current.counts.antigravityCollected, 1)
    assert.equal(current.counts.apiSnapshotCreated, agentId === 'claude' ? 1 : 0)
    const codexSnapshot = snapshot('chatgpt', {
      agentId: 'codex',
      rateLimitSource: 'official',
      rateLimits: [
        { id: 'primary', remainingPercent: 73 },
        { id: 'secondary', remainingPercent: 41 }
      ]
    })
    current.resolveAgent(agentId === 'codex' ? 'codex' : 'codexCapsule', codexSnapshot)
    await new Promise(setImmediate)
    assert.equal(current.capsuleSnapshots.at(-1).capsuleQuotas.codex.weekly, 41)
    assert.equal(current.capsuleSnapshots.at(-1).capsuleQuotas.antigravity, undefined)
    current.resolveAgent(
      'antigravity',
      snapshot('antigravity', {
        agentId: 'antigravity',
        available: true,
        antigravityFreshUntilMs: Date.now() + 120_000,
        rateLimits: [
          {
            id: 'ag:Gemini:300',
            remainingPercent: 62,
            resetsAt: new Date(Date.now() + 60_000).toISOString()
          },
          { id: 'ag:Gemini:10080', remainingPercent: 28 }
        ]
      })
    )
    await refreshed

    assert.deepEqual(JSON.parse(JSON.stringify(runtime.getCapsuleSnapshot().capsuleQuotas)), {
      codex: { fiveHour: 73, weekly: 41 },
      antigravity: { fiveHour: 62, weekly: 28 }
    })
    assert.equal(runtime.currentSnapshot.capsuleQuotas, undefined)
    assert.ok(current.rendererSnapshots.every((value) => value.capsuleQuotas === undefined))
    assert.deepEqual(current.capsuleSnapshots.at(-1).capsuleQuotas.codex, {
      fiveHour: 73,
      weekly: 41
    })
    assert.equal(runtime.currentSnapshot.agentId, agentId)
    assert.equal(
      runtime.currentSnapshot.teamPeers[0].authMode,
      agentId === 'codex' ? 'chatgpt' : 'api'
    )
    if (agentId !== 'antigravity')
      assert.equal(runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota, undefined)
    if (agentId === 'claude')
      assert.equal(runtime.currentSnapshot.teamPeers[0].remainingPercent, undefined)
  }
})

test('multi 任一额度源失败时保留另一端新值', async () => {
  const current = fixture()
  current.runtime.persistedState.settings = {
    agentId: 'claude',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  const refreshed = current.runtime.refreshStatus()
  current.resolveAgent(
    'codexCapsule',
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimitSource: 'official',
      rateLimits: [{ id: 'primary', remainingPercent: 84 }]
    })
  )
  current.rejectAgent('antigravity', new Error('sidecar unavailable'))
  await refreshed
  assert.deepEqual(JSON.parse(JSON.stringify(current.runtime.getCapsuleSnapshot().capsuleQuotas)), {
    codex: { fiveHour: 84 }
  })
  assert.equal(current.runtime.currentSnapshot.agentId, 'claude')
})

test('multi 手动模式的 Sidecar 文件事件只重读 Gemini，并按窗口到期清除胶囊额度', async () => {
  const current = fixture()
  const { runtime, clock } = current
  runtime.persistedState.settings = {
    agentId: 'codex',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  runtime.currentSnapshot = snapshot('chatgpt', { agentId: 'codex', teamPeers: [] })
  runtime.syncAntigravityQuotaWatcher()
  const now = clock.Date.now()
  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  assert.equal(current.counts.collected, 0)
  assert.equal(current.counts.antigravityCollected, 1)
  current.resolveAgent(
    'antigravity',
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: now + 120_000,
      rateLimits: [
        {
          id: 'ag:Gemini:300',
          remainingPercent: 12,
          resetsAt: new Date(now + 60_000).toISOString()
        },
        { id: 'ag:Gemini:10080', remainingPercent: 30 }
      ]
    })
  )
  await new Promise(setImmediate)
  assert.deepEqual(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, {
    fiveHour: 12,
    weekly: 30
  })
  assert.equal(runtime.currentSnapshot.agentId, 'codex')
  assert.deepEqual(runtime.currentSnapshot.teamPeers, [])

  clock.advanceTo(now + 60_000)
  assert.deepEqual(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, { weekly: 30 })
  clock.advanceTo(now + 120_000)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, undefined)
  assert.equal(runtime.currentSnapshot.agentId, 'codex')
  assert.equal(current.counts.collected, 0)
})

test('切回单模式后丢弃 multi 在途额度结果', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings = {
    agentId: 'codex',
    capsuleContentMode: 'multi',
    refreshMode: 'manual',
    island: { enabled: false }
  }
  const refreshed = runtime.refreshStatus()
  await runtime.updateSettings(null, { capsuleContentMode: 'single' })
  current.resolveAgent(
    'codex',
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimitSource: 'official',
      rateLimits: [{ id: 'primary', remainingPercent: 99 }]
    })
  )
  current.resolveAgent(
    'antigravity',
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: Date.now() + 120_000,
      rateLimits: [{ id: 'ag:Gemini:300', remainingPercent: 99 }]
    })
  )
  await new Promise(setImmediate)
  assert.equal(current.counts.collected, 2)
  assert.equal(current.counts.antigravityCollected, 1)
  current.resolveAgent(
    'codex',
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimitSource: 'official',
      rateLimits: [{ id: 'primary', remainingPercent: 55 }]
    })
  )
  await refreshed
  assert.equal(runtime.getCapsuleSnapshot(), runtime.currentSnapshot)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas, undefined)
  assert.equal(runtime.capsuleCodexQuota, undefined)
  assert.equal(runtime.capsuleGeminiQuota, undefined)
})

test('较新的 Sidecar 读取失败后，不接收更早在途的成功快照', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings = {
    agentId: 'codex',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  runtime.syncAntigravityQuotaWatcher()

  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  current.changeQuota({ mtimeMs: 3, size: 0 }, { mtimeMs: 2, size: 20 })
  assert.equal(current.counts.antigravityCollected, 2)
  current.rejectAgent('antigravity', new Error('Sidecar file was removed'), 1)
  await new Promise(setImmediate)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, undefined)
  const publishedAfterLatestFailure = current.capsuleSnapshots.length

  current.resolveAgent(
    'antigravity',
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: Date.now() + 120_000,
      rateLimits: [{ id: 'ag:Gemini:300', remainingPercent: 99 }]
    })
  )
  await new Promise(setImmediate)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, undefined)
  assert.equal(current.capsuleSnapshots.length, publishedAfterLatestFailure)
  assert.equal(current.counts.collected, 0)
})

test('主 Agent 为 Antigravity 时 Sidecar 文件事件不采集 Codex', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings = {
    agentId: 'antigravity',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  runtime.currentSnapshot = snapshot('antigravity', { agentId: 'antigravity' })
  runtime.syncAntigravityQuotaWatcher()

  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  assert.equal(current.counts.antigravityCollected, 1)
  assert.equal(current.counts.collected, 0)
  current.resolveAgent(
    'antigravity',
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: Date.now() + 120_000,
      rateLimits: [{ id: 'ag:Gemini:300', remainingPercent: 51 }]
    })
  )
  await new Promise(setImmediate)
  assert.equal(current.counts.collected, 0)
  assert.equal(runtime.currentSnapshot.agentId, 'antigravity')
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, 51)

  current.changeQuota({ mtimeMs: 3, size: 0 }, { mtimeMs: 2, size: 20 })
  current.rejectAgent('antigravity', new Error('Sidecar unavailable'))
  await new Promise(setImmediate)
  assert.equal(current.counts.codexCapsuleCollected, 0)
  assert.equal(runtime.currentSnapshot.available, false)
  assert.equal(runtime.currentSnapshot.rateLimits.length, 0)
  assert.match(runtime.currentSnapshot.officialIssue, /Sidecar unavailable/)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity, undefined)
  assert.equal(current.lanSnapshots.at(-1).antigravityGeminiQuota, undefined)
})

test('主 Agent 为 Antigravity 时 Sidecar 新快照越过慢 Codex 刷新并保护详情和团队额度', async () => {
  const current = fixture()
  const { runtime, clock } = current
  runtime.persistedState.settings = {
    agentId: 'antigravity',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  runtime.currentSnapshot = snapshot('antigravity', {
    agentId: 'antigravity',
    teamPeers: []
  })
  runtime.syncAntigravityQuotaWatcher()
  const now = clock.Date.now()
  const gemini = (remainingPercent, validForMs) =>
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: now + 180_000,
      rateLimits: [
        {
          id: 'ag:Gemini:300',
          remainingPercent,
          resetsAt: new Date(now + validForMs).toISOString()
        },
        {
          id: 'ag:Gemini:10080',
          remainingPercent: 36,
          resetsAt: new Date(now + 180_000).toISOString()
        }
      ]
    })

  let fullRefreshFinished = false
  const fullRefresh = runtime.refreshStatus().then(() => {
    fullRefreshFinished = true
  })
  assert.equal(current.counts.antigravityCollected, 1)
  assert.equal(current.counts.collected, 0)
  assert.equal(current.counts.codexCapsuleCollected, 1)
  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  assert.equal(current.counts.antigravityCollected, 2)

  // 新读取先完成；完整刷新仍被 Codex 扫描阻塞。
  current.resolveAgent('antigravity', gemini(88, 120_000), 1)
  await new Promise(setImmediate)
  assert.equal(fullRefreshFinished, false)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 88)
  assert.equal(
    runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota['5h'].remainingPercent,
    88
  )
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, 88)
  const latestMainPush = current.rendererSnapshots.at(-1)
  assert.equal(latestMainPush.rateLimits[0].remainingPercent, 88)
  const mainPushCount = current.rendererSnapshots.length

  // 更早读取随后返回；它不能回退胶囊、主详情或团队榜。
  current.resolveAgent('antigravity', gemini(17, 30_000), 0)
  await new Promise(setImmediate)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 88)
  assert.equal(
    runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota['5h'].remainingPercent,
    88
  )
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, 88)
  assert.equal(current.rendererSnapshots.length, mainPushCount)

  // 旧快照的到期点过去时，新快照仍然有效。
  clock.advanceTo(now + 30_000)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 88)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, 88)
  current.resolveAgent(
    'codexCapsule',
    snapshot('chatgpt', {
      agentId: 'codex',
      rateLimitSource: 'official',
      rateLimits: [{ id: 'primary', remainingPercent: 51 }]
    })
  )
  await fullRefresh
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 88)
})

test('旧 Agent 额度预热未结束时立即发布新的 0% 快照，手动重查汇总沿用新额度', async () => {
  const current = fixture()
  const { runtime } = current
  runtime.persistedState.settings = {
    agentId: 'antigravity',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  const original = snapshot('antigravity', {
    agentId: 'antigravity',
    available: true,
    tokenUsageUpdatedAt: 'old-token-usage',
    rateLimits: [{ id: 'ag:Gemini:300', remainingPercent: 20 }]
  })
  runtime.currentSnapshot = {
    ...original,
    teamPeers: runtime.buildTeamPeers(original),
    tokenUsageUpdatedAt: 'old-token-usage'
  }
  runtime.syncAntigravityQuotaWatcher()
  const warmCalls = []
  runtime.warmAllAgentUsageTotals = (options) => {
    const deferred = Promise.withResolvers()
    warmCalls.push({ ...deferred, options })
    return deferred.promise
  }
  const codex = snapshot('chatgpt', {
    agentId: 'codex',
    rateLimitSource: 'official',
    rateLimits: [{ id: 'primary', remainingPercent: 52 }]
  })
  const gemini = (remainingPercent) =>
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: Date.now() + 180_000,
      rateLimits: [{ id: 'ag:Gemini:300', remainingPercent }]
    })

  const fullRefresh = runtime.refreshStatus()
  current.resolveAgent('codexCapsule', codex)
  current.resolveAgent('antigravity', gemini(20))
  await new Promise(setImmediate)
  assert.equal(warmCalls.length, 1)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 20)

  // Sidecar 新值应先发布详情/本机榜，不能等旧预热或新预热完成。
  current.changeQuota({ mtimeMs: 2, size: 20 }, { mtimeMs: 1, size: 20 })
  assert.equal(current.counts.antigravityCollected, 2)
  current.resolveAgent('antigravity', gemini(0))
  await new Promise(setImmediate)
  assert.equal(warmCalls.length, 2)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 0)
  assert.equal(
    runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota['5h'].remainingPercent,
    0
  )
  assert.equal(current.lanSnapshots.at(-1).antigravityGeminiQuota['5h'].remainingPercent, 0)
  assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, 'old-token-usage')

  const recheck = runtime.refreshStatus({ recheckAntigravity: true })
  assert.equal(runtime.pendingRefreshOptions.recheckAntigravity, true)
  warmCalls[0].resolve({ '1d': { antigravity: 11 } })
  await new Promise(setImmediate)
  assert.equal(current.counts.antigravityCollected, 3)
  assert.equal(current.counts.codexCapsuleCollected, 2)
  current.resolveAgent('codexCapsule', codex)
  current.resolveAgent('antigravity', gemini(0))
  await new Promise(setImmediate)
  assert.equal(warmCalls.length, 3)

  // 旧 Sidecar 的 warm 在重查开始后收尾，不能重新发布旧结果。
  warmCalls[1].resolve({ '1d': { antigravity: 11 } })
  await new Promise(setImmediate)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 0)
  assert.equal(runtime.currentSnapshot.tokenUsageUpdatedAt, 'old-token-usage')

  const latestTotals = { '1d': { antigravity: 49 } }
  runtime.getCachedAgentTokenTotals = () => latestTotals
  current.clock.advanceTo(current.clock.Date.now() + 1_000)
  warmCalls[2].resolve(latestTotals)
  await Promise.all([fullRefresh, recheck])
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, 0)
  assert.equal(
    runtime.currentSnapshot.tokenUsageUpdatedAt,
    new Date(current.clock.Date.now()).toISOString()
  )
  assert.equal(runtime.currentSnapshot.teamPeers[0].tokenUsageByAgent, latestTotals)
  assert.equal(
    runtime.currentSnapshot.teamPeers[0].antigravityGeminiQuota['5h'].remainingPercent,
    0
  )
})

test('相同四个百分比不重复发送来源快照，但相同额度的新期限仍延长并按新期限过期', async () => {
  const current = fixture()
  const { runtime, clock } = current
  runtime.persistedState.settings = {
    agentId: 'codex',
    capsuleContentMode: 'multi',
    refreshMode: 'manual'
  }
  const now = clock.Date.now()
  const codex = snapshot('chatgpt', {
    agentId: 'codex',
    rateLimitSource: 'official',
    rateLimits: [
      { id: 'primary', remainingPercent: 71 },
      { id: 'secondary', remainingPercent: 39 }
    ]
  })
  const gemini = (fiveHourValidForMs) =>
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: now + 240_000,
      rateLimits: [
        {
          id: 'ag:Gemini:300',
          remainingPercent: 61,
          resetsAt: new Date(now + fiveHourValidForMs).toISOString()
        },
        {
          id: 'ag:Gemini:10080',
          remainingPercent: 33,
          resetsAt: new Date(now + 180_000).toISOString()
        }
      ]
    })

  const first = runtime.refreshStatus()
  current.resolveAgent('codex', codex)
  current.resolveAgent('antigravity', gemini(30_000))
  await first
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getCapsuleSnapshot().capsuleQuotas)), {
    codex: { fiveHour: 71, weekly: 39 },
    antigravity: { fiveHour: 61, weekly: 33 }
  })
  const sourcePushCount = current.capsuleSnapshots.length - current.rendererSnapshots.length
  const firstFiveHourExpiry = runtime.capsuleGeminiQuota['5h'].validUntilMs
  const globalPushStart = current.rendererSnapshots.length

  const second = runtime.refreshStatus()
  current.resolveAgent('codex', codex)
  current.resolveAgent('antigravity', gemini(90_000))
  await second
  assert.equal(current.rendererSnapshots.length - globalPushStart, 3)
  assert.equal(current.rendererSnapshots[globalPushStart].isRefreshing, true)
  assert.equal(current.rendererSnapshots.at(-1).isRefreshing, false)
  assert.equal(current.capsuleSnapshots.length - current.rendererSnapshots.length, sourcePushCount)
  assert.ok(runtime.capsuleGeminiQuota['5h'].validUntilMs > firstFiveHourExpiry)

  clock.advanceTo(firstFiveHourExpiry)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, 61)
  clock.advanceTo(runtime.capsuleGeminiQuota['5h'].validUntilMs)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.fiveHour, undefined)
  assert.equal(runtime.getCapsuleSnapshot().capsuleQuotas.antigravity.weekly, 33)
  assert.equal(
    current.capsuleSnapshots.length - current.rendererSnapshots.length,
    sourcePushCount + 1
  )
})
