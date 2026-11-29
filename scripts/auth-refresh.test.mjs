/* eslint-disable @typescript-eslint/explicit-function-return-type */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import {
  expireAntigravityQuotaSnapshot,
  getNextAntigravityQuotaExpiry
} from '../src/main/services/antigravity-quota.ts'

const source = await readFile(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const parsed = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true)

function fixtureClock() {
  let now = Date.now()
  const timers = new Map()
  return {
    Date: class extends Date {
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
  const counts = { collected: 0, antigravityCollected: 0, quotaCleared: 0 }
  const watchers = new Map()
  const clock = fixtureClock()
  const authPath = '/isolated/auth.json'
  const quotaPath = '/isolated/quota.json'
  const runtime = vm.createContext({
    ...clock,
    refreshPromise: undefined,
    pendingRefreshOptions: undefined,
    watchedCodexAuthPath: undefined,
    watchedAntigravityQuotaPath: undefined,
    antigravityQuotaExpiryTimer: undefined,
    antigravitySidecarStatus: undefined,
    antigravitySidecarInstallPromise: undefined,
    ANTIGRAVITY_PACKAGED_RESOURCES_PATH: undefined,
    MAX_TIMER_DELAY_MS: 2_147_483_647,
    isQuitting: false,
    windowKeeper: undefined,
    currentSnapshot: { canRefresh: true, generatedAt: 'before', issues: [] },
    persistedState: { settings: { agentId: 'codex' } },
    canRefreshStatus: () => runtime.currentSnapshot.canRefresh !== false,
    expireAntigravityQuotaSnapshot,
    getNextAntigravityQuotaExpiry,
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
    broadcastSnapshot: () => undefined,
    refreshTrayMenu: () => undefined,
    perfStart: () => undefined,
    perfEnd: () => undefined,
    collectUsageSnapshot() {
      counts.collected++
      return new Promise((resolve) => pending.push(resolve))
    },
    collectAntigravityUsageSnapshot() {
      counts.antigravityCollected++
      return new Promise((resolve) => pending.push(resolve))
    },
    warmAllAgentUsageTotals: async () => {},
    getCachedTokenTotals: () => ({}),
    getCachedCostTotals: () => ({}),
    getCachedAgentTokenTotals: () => ({}),
    app: { getVersion: () => 'test' },
    lanService: { broadcastSnapshot: () => undefined, getPeers: () => [] },
    syncCapsuleWindowBounds: () => undefined,
    syncRefreshTimer: () => undefined
  })
  const functions = [
    'refreshStatus',
    'watchCodexAuthFile',
    'syncAntigravityQuotaWatcher',
    'clearAntigravityQuotaWatcher',
    'updateAntigravitySidecarInstallation',
    'setCurrentSnapshot',
    'syncAntigravityQuotaExpiryTimer',
    'clearAntigravityQuotaExpiryTimer',
    'expireCurrentAntigravityQuota',
    'buildTeamPeers',
    'isCodexQuotaSnapshot',
    'getSelfRemaining',
    'getShortWindow',
    'getLongWindow'
  ].map((name) => {
    const declaration = parsed.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name
    )
    assert.ok(declaration, `missing ${name}`)
    return declaration.getText(parsed)
  })
  const javascript = ts.transpileModule(functions.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  }).outputText
  vm.runInContext(javascript, runtime)
  return {
    runtime,
    counts,
    pending,
    clock,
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
  current.runtime.warmAllAgentUsageTotals = async () => {}
  finishWarmup()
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
  const { runtime, clock, counts } = fixture()
  runtime.persistedState.settings = { agentId: 'antigravity', refreshMode: 'manual' }
  const now = clock.Date.now()
  runtime.setCurrentSnapshot(
    snapshot('antigravity', {
      agentId: 'antigravity',
      available: true,
      antigravityFreshUntilMs: now + 120_000,
      rateLimits: [
        {
          remainingPercent: 12,
          usedPercent: 88,
          resetsAt: new Date(now + 60_000).toISOString(),
          resetsInSeconds: 60
        },
        { remainingPercent: 30, usedPercent: 70 }
      ]
    })
  )
  clock.advanceTo(now + 60_000)
  assert.equal(runtime.currentSnapshot.rateLimits[0].remainingPercent, undefined)
  assert.equal(runtime.currentSnapshot.rateLimits[0].resetsInSeconds, 0)
  assert.equal(runtime.currentSnapshot.rateLimits[1].remainingPercent, 30)
  assert.match(runtime.currentSnapshot.officialIssue, /部分窗口/)

  clock.advanceTo(now + 120_000)
  assert.equal(runtime.currentSnapshot.available, false)
  assert.equal(runtime.currentSnapshot.rateLimits[1].usedPercent, undefined)
  assert.match(runtime.currentSnapshot.officialIssue, /同步超时/)
  assert.equal(counts.antigravityCollected, 0)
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
  current.runtime.warmAllAgentUsageTotals = async () => {}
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
