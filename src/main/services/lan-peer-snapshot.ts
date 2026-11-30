import type {
  AgentId,
  AntigravityGeminiQuota,
  AntigravityGeminiQuotaWindow,
  AuthMode,
  UsageWindow
} from '../../shared/capsule.ts'
import type { PeerSnapshot } from './lan.ts'

const SNAPSHOT_AUTH_MODES: readonly AuthMode[] = ['chatgpt', 'api', 'none']
const SNAPSHOT_USAGE_WINDOWS: readonly UsageWindow[] = ['1d', '7d', '30d']
const MAX_DATE_TIMESTAMP_MS = 8_640_000_000_000_000
const GEMINI_PERCENT_SCALE = 10
// 旧版客户端只识别快照内的这三种工具。
const SNAPSHOT_AGENT_IDS: readonly AgentId[] = ['codex', 'claude', 'opencode']

interface GeminiQuotaWireWindow {
  remainingPercent: number
  validForMs: number
}

type GeminiQuotaWire = Partial<Record<keyof AntigravityGeminiQuota, GeminiQuotaWireWindow>>

export interface PeerSnapshotPayload {
  snapshot?: PeerSnapshot
  antigravityTokenUsage?: Partial<Record<UsageWindow, number>>
  antigravityGeminiQuota?: GeminiQuotaWire
}

export function encodePeerSnapshot(
  snapshot: PeerSnapshot,
  nowMs = Date.now()
): PeerSnapshotPayload {
  const { antigravityGeminiQuota, ...legacyFields } = snapshot
  const tokenUsageByAgent = { ...snapshot.tokenUsageByAgent }
  const tokenUsage = { ...snapshot.tokenUsage }
  let legacySnapshot: PeerSnapshot | undefined
  let antigravityTokenUsage: PeerSnapshotPayload['antigravityTokenUsage']
  for (const window of SNAPSHOT_USAGE_WINDOWS) {
    const totals = tokenUsageByAgent[window]
    if (totals?.antigravity === undefined) continue
    const { antigravity, ...otherAgents } = totals
    tokenUsageByAgent[window] = otherAgents
    const legacyTotal = Object.values(otherAgents).reduce((sum, count) => sum + (count ?? 0), 0)
    tokenUsage[window] = legacyTotal
    legacySnapshot ??= { ...legacyFields, tokenUsage, tokenUsageByAgent }
    if (isTokenCount(antigravity) && isTokenCount(legacyTotal + antigravity)) {
      antigravityTokenUsage ??= {}
      antigravityTokenUsage[window] = antigravity
    }
  }

  // 已发布的旧客户端严格校验 snapshot 内字段，新增统计放在消息外层。
  return {
    snapshot: legacySnapshot ?? legacyFields,
    antigravityTokenUsage,
    antigravityGeminiQuota: encodeAntigravityGeminiQuota(antigravityGeminiQuota, nowMs)
  }
}

export function mergeAntigravityTokenUsage(
  snapshot: PeerSnapshot | undefined,
  extension: unknown
): PeerSnapshot | undefined {
  if (!snapshot || !isRecord(extension)) return undefined
  const tokenUsage = { ...snapshot.tokenUsage }
  const tokenUsageByAgent = { ...snapshot.tokenUsageByAgent }
  for (const [key, count] of Object.entries(extension)) {
    const window = SNAPSHOT_USAGE_WINDOWS.find((window) => window === key)
    if (!window || !isTokenCount(count)) return undefined
    const total = (tokenUsage[window] ?? 0) + count
    if (!isTokenCount(total)) return undefined
    tokenUsage[window] = total
    tokenUsageByAgent[window] = { ...tokenUsageByAgent[window], antigravity: count }
  }
  return { ...snapshot, tokenUsage, tokenUsageByAgent }
}

function encodeAntigravityGeminiQuota(
  quota: AntigravityGeminiQuota | undefined,
  nowMs: number
): GeminiQuotaWire | undefined {
  const fiveHour = encodeGeminiQuotaWindow(quota?.['5h'], nowMs)
  const weekly = encodeGeminiQuotaWindow(quota?.['7d'], nowMs)
  if (!fiveHour && !weekly) return undefined
  return { ...(fiveHour && { '5h': fiveHour }), ...(weekly && { '7d': weekly }) }
}

function encodeGeminiQuotaWindow(
  window: AntigravityGeminiQuotaWindow | undefined,
  nowMs: number
): GeminiQuotaWireWindow | undefined {
  if (!window || !isGeminiPercent(window.remainingPercent)) return undefined
  const validForMs = window.validUntilMs - nowMs
  if (!isValidGeminiQuotaDuration(validForMs, nowMs)) return undefined
  return { remainingPercent: window.remainingPercent, validForMs }
}

export function decodeAntigravityGeminiQuota(
  value: unknown,
  receivedAtMs: number
): AntigravityGeminiQuota | undefined {
  if (!isRecord(value)) return undefined
  const quota: AntigravityGeminiQuota = {}
  for (const [period, window] of Object.entries(value)) {
    if ((period !== '5h' && period !== '7d') || !isGeminiQuotaWireWindow(window, receivedAtMs))
      return undefined
    quota[period] = {
      remainingPercent: window.remainingPercent,
      // 以接收端的经过时间计时，避免两端时钟偏差或校时影响窗口寿命。
      validUntilMs: receivedAtMs + window.validForMs
    }
  }
  return quota['5h'] || quota['7d'] ? quota : undefined
}

function isGeminiQuotaWireWindow(value: unknown, nowMs: number): value is GeminiQuotaWireWindow {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    isGeminiPercent(value.remainingPercent) &&
    isValidGeminiQuotaDuration(value.validForMs, nowMs)
  )
}

function isGeminiPercent(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    value >= 0 &&
    value <= 100 &&
    Math.round(value * GEMINI_PERCENT_SCALE) / GEMINI_PERCENT_SCALE === value
  )
}

function isValidGeminiQuotaDuration(value: unknown, nowMs: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_DATE_TIMESTAMP_MS - nowMs
  )
}

export function getActiveGeminiQuota(
  quota: AntigravityGeminiQuota | undefined,
  nowMs: number
): AntigravityGeminiQuota | undefined {
  if (!quota) return undefined
  const fiveHour = (quota['5h']?.validUntilMs ?? 0) > nowMs ? quota['5h'] : undefined
  const weekly = (quota['7d']?.validUntilMs ?? 0) > nowMs ? quota['7d'] : undefined
  if (!fiveHour && !weekly) return undefined
  if (fiveHour === quota['5h'] && weekly === quota['7d']) return quota
  return { ...(fiveHour && { '5h': fiveHour }), ...(weekly && { '7d': weekly }) }
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isOptionalNumber(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value))
}

function validateWindow(value: unknown): boolean {
  if (!isRecord(value) || typeof value.label !== 'string') return false
  return (
    Object.keys(value).every((key) => key === 'label' || key === 'remainingPercent') &&
    isOptionalNumber(value.remainingPercent)
  )
}

function validateUsageTotals(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([window, total]) =>
        SNAPSHOT_USAGE_WINDOWS.some((item) => item === window) && isOptionalNumber(total)
    )
  )
}

function validateAgentTotals(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([agent, total]) =>
        SNAPSHOT_AGENT_IDS.some((item) => item === agent) && isOptionalNumber(total)
    )
  )
}

function validateUsageByAgent(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.entries(value).every(
      ([window, totals]) =>
        SNAPSHOT_USAGE_WINDOWS.some((item) => item === window) &&
        (totals === undefined || validateAgentTotals(totals))
    )
  )
}

export function validatePeerSnapshot(value: unknown): value is PeerSnapshot {
  if (!isRecord(value)) return false
  // 只验证协议的有限层结构，避免对网络对象递归遍历或深比较后才发现异常。
  return Object.entries(value).every(([key, field]) => {
    switch (key) {
      case 'nickname':
      case 'weeklyResetsAt':
      case 'appVersion':
        return field === undefined || typeof field === 'string'
      case 'authMode':
        return field === undefined || SNAPSHOT_AUTH_MODES.some((mode) => mode === field)
      case 'remainingPercent':
      case 'resetCreditCount':
        return isOptionalNumber(field)
      case 'shortWindow':
      case 'longWindow':
        return field === undefined || validateWindow(field)
      case 'tokenUsage':
      case 'costUsage':
        return field === undefined || validateUsageTotals(field)
      case 'tokenUsageByAgent':
        return field === undefined || validateUsageByAgent(field)
      default:
        return false
    }
  })
}
